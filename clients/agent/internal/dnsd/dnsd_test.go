package dnsd_test

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"souverainnet/clients/agent/internal/dnsd"
	"souverainnet/clients/agent/internal/essais"
)

type compteur struct {
	n   atomic.Int64
	rep func([]byte) []byte
}

func (c *compteur) Resoudre(_ context.Context, req []byte) ([]byte, error) {
	c.n.Add(1)
	if c.rep != nil {
		return c.rep(req), nil
	}
	return essais.Reponse(req, 1), nil
}

func serveur(t *testing.T, a dnsd.Amont, ext ...string) *dnsd.Serveur {
	t.Helper()
	e := &dnsd.Etat{Extensions: map[string]struct{}{}}
	for _, x := range ext {
		e.Extensions[x] = struct{}{}
	}
	s, err := dnsd.Nouveau("127.0.0.1:0", e, a)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func rcode(r []byte) int { return int(r[3] & 0x0F) }

// CLI-06, INV-02 : seules les extensions de la configuration atteignent l'amont ; tout autre nom reçoit REFUSED et
// AUCUN appel amont n'a lieu (aucun paquet ne part).
func TestSeulesLesExtensionsSontResolues(t *testing.T) {
	a := &compteur{}
	s := serveur(t, a, "bni", "afriq")
	for _, nom := range []string{
		"boutique.bni", "BOUTIQUE.BNI", "a.b.c.afriq", "bni", "x.Bni", "sonde.bni",
	} {
		r := s.Traiter(context.Background(), essais.Requete(nom, 1, 0), false)
		if r == nil || rcode(r) != dnsd.RcodeOK {
			t.Errorf("%s : extension non résolue", nom)
		}
	}
	apres := a.n.Load()
	if apres != 6 {
		t.Fatalf("appels amont = %d, 6 attendus", apres)
	}
	for _, nom := range []string{
		"www.google.com", "whatsapp.com", "facebook.com", "youtube.com", "banque.example.org", "bni.com", "bni.example",
		"x.bni.fr", "monbni", "bnix", "afriq.net", "localhost", "a.b.local", "souverain", "1.0.0.127.in-addr.arpa", "xn--bni", "",
		"come", "nete", "orga", "www.bni.zeta.com",
	} {
		r := s.Traiter(context.Background(), essais.Requete(nom, 1, 0), false)
		if r == nil || rcode(r) != dnsd.RcodeRefused {
			t.Errorf("%q : devait être REFUSED", nom)
		}
	}
	if a.n.Load() != apres {
		t.Fatalf("INV-02 : %d requêtes hors extension ont atteint l'amont", a.n.Load()-apres)
	}
}

// E-13 : une extension retirée de la configuration n'est plus résolue dès le remplacement de l'état.
func TestExtensionRetireeNEstPlusResolue(t *testing.T) {
	a := &compteur{}
	s := serveur(t, a, "bni", "zeta")
	if rcode(s.Traiter(context.Background(), essais.Requete("a.zeta", 1, 0), false)) != dnsd.RcodeOK {
		t.Fatal("zeta devait être résolue")
	}
	s.Remplacer(&dnsd.Etat{Extensions: map[string]struct{}{"bni": {}}})
	n := a.n.Load()
	if rcode(s.Traiter(context.Background(), essais.Requete("a.zeta", 1, 0), false)) != dnsd.RcodeRefused || a.n.Load() != n {
		t.Fatal("extension retirée toujours résolue")
	}
}

// CLI-14 : refus de toute adresse d'écoute qui n'est pas de bouclage.
func TestEcouteBouclageSeulement(t *testing.T) {
	for _, adr := range []string{"0.0.0.0:53", "192.168.1.10:53", "8.8.8.8:53", "[::]:53", "localhost:53", ":53", "10.0.0.1:5353"} {
		if _, err := dnsd.Nouveau(adr, &dnsd.Etat{}, &compteur{}); err == nil {
			t.Errorf("%s accepté", adr)
		}
	}
	for _, adr := range []string{"127.0.53.1:53", "127.0.0.1:5353", "[::1]:53"} {
		if _, err := dnsd.Nouveau(adr, &dnsd.Etat{}, &compteur{}); err != nil {
			t.Errorf("%s refusé : %v", adr, err)
		}
	}
}

// CLI-06 : requêtes mal formées, réponses, opcodes et transferts de zone.
func TestRequetesAnormales(t *testing.T) {
	a := &compteur{}
	s := serveur(t, a, "bni")
	ctx := context.Background()
	if s.Traiter(ctx, []byte{1, 2, 3}, false) != nil {
		t.Error("trop courte : pas de réponse attendue")
	}
	rep := essais.Requete("a.bni", 1, 0)
	rep[2] |= 0x80
	if s.Traiter(ctx, rep, false) != nil {
		t.Error("une réponse reçue comme requête doit être ignorée (pas de boucle)")
	}
	deux := essais.Requete("a.bni", 1, 0)
	deux[5] = 2
	if r := s.Traiter(ctx, deux, false); r == nil || rcode(r) != dnsd.RcodeFormErr {
		t.Error("deux questions : FORMERR attendu")
	}
	comp := append([]byte{0xAB, 0xCD, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0}, 0xC0, 0x0C, 0, 1, 0, 1)
	if r := s.Traiter(ctx, comp, false); r == nil || rcode(r) != dnsd.RcodeFormErr {
		t.Error("compression dans la question : FORMERR attendu")
	}
	op := essais.Requete("a.bni", 1, 0)
	op[2] |= 0x28 // opcode NOTIFY
	if r := s.Traiter(ctx, op, false); r == nil || rcode(r) != dnsd.RcodeNotImp {
		t.Error("opcode ≠ QUERY : NOTIMP attendu")
	}
	for _, typ := range []uint16{251, 252} {
		if r := s.Traiter(ctx, essais.Requete("a.bni", typ, 0), false); r == nil || rcode(r) != dnsd.RcodeRefused {
			t.Errorf("type %d : REFUSED attendu", typ)
		}
	}
	long := ""
	for i := 0; i < 6; i++ {
		long += "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa."
	}
	if r := s.Traiter(ctx, essais.Requete(long+"bni", 1, 0), false); r == nil || rcode(r) != dnsd.RcodeFormErr {
		t.Error("nom de plus de 253 octets : FORMERR attendu")
	}
	if a.n.Load() != 0 {
		t.Errorf("une requête anormale a atteint l'amont (%d)", a.n.Load())
	}
}

// Le client reçoit son identifiant et sa question dans la réponse de refus.
func TestReponseRefusRecopie(t *testing.T) {
	s := serveur(t, &compteur{}, "bni")
	q := essais.Requete("www.example.com", 1, 0)
	r := s.Traiter(context.Background(), q, true)
	if r[0] != q[0] || r[1] != q[1] || r[2]&0x80 == 0 || r[2]&0x01 == 0 || r[5] != 1 || string(r[12:]) != string(q[12:]) {
		t.Errorf("réponse de refus incohérente : % x", r)
	}
}

// UDP : une réponse trop grande est tronquée (TC) pour que le client réessaie en TCP.
func TestTroncatureUDP(t *testing.T) {
	a := &compteur{rep: func(req []byte) []byte { return essais.Reponse(req, 60) }}
	s := serveur(t, a, "bni")
	q := essais.Requete("a.bni", 1, 0)
	r := s.Traiter(context.Background(), q, true)
	if r[2]&0x02 == 0 || len(r) > 512 || r[6] != 0 || r[7] != 0 {
		t.Errorf("réponse non tronquée : TC=%v, %d octets", r[2]&0x02 != 0, len(r))
	}
	r = s.Traiter(context.Background(), essais.Requete("a.bni", 1, 4096), true)
	if r[2]&0x02 != 0 {
		t.Error("avec EDNS0 4096 (borné à 1232), 60 enregistrements de 16 octets tiennent")
	}
	if r = s.Traiter(context.Background(), q, false); r[2]&0x02 != 0 || len(r) < 900 {
		t.Error("en TCP, aucune troncature")
	}
}

// Sockets réelles : UDP et TCP sur une adresse de bouclage.
func TestSocketsReelles(t *testing.T) {
	a := &compteur{}
	s := serveur(t, a, "bni")
	ctx, annuler := context.WithCancel(context.Background())
	defer annuler()
	if err := s.Demarrer(ctx); err != nil {
		t.Fatal(err)
	}
	defer s.Arreter()
	udp, tcp := s.Adresse()
	c, err := net.Dial("udp", udp)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	_ = c.SetDeadline(time.Now().Add(3 * time.Second))
	_, _ = c.Write(essais.Requete("a.bni", 1, 0))
	buf := make([]byte, 600)
	n, err := c.Read(buf)
	if err != nil || rcode(buf[:n]) != dnsd.RcodeOK {
		t.Fatalf("UDP : %v rcode %d", err, rcode(buf[:max(n, 4)]))
	}
	_, _ = c.Write(essais.Requete("www.example.com", 1, 0))
	n, err = c.Read(buf)
	if err != nil || rcode(buf[:n]) != dnsd.RcodeRefused {
		t.Fatalf("UDP hors extension : %v", err)
	}
	ct, err := net.Dial("tcp", tcp)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ct.Close() }()
	_ = ct.SetDeadline(time.Now().Add(3 * time.Second))
	for _, nom := range []string{"b.bni", "www.example.com"} {
		q := essais.Requete(nom, 1, 0)
		_, _ = ct.Write(append([]byte{byte(len(q) >> 8), byte(len(q))}, q...))
		var l [2]byte
		if _, err := io.ReadFull(ct, l[:]); err != nil {
			t.Fatal(err)
		}
		r := make([]byte, binary.BigEndian.Uint16(l[:]))
		_, _ = io.ReadFull(ct, r)
		attendu := dnsd.RcodeOK
		if nom == "www.example.com" {
			attendu = dnsd.RcodeRefused
		}
		if rcode(r) != attendu {
			t.Errorf("TCP %s : rcode %d", nom, rcode(r))
		}
	}
	if a.n.Load() != 2 {
		t.Errorf("amont appelé %d fois, 2 attendues", a.n.Load())
	}
}

// Une panne de l'amont donne SERVFAIL au client (jamais une attente infinie) et ne s'étend pas aux autres noms.
func TestPanneAmont(t *testing.T) {
	s := serveur(t, panne{}, "bni")
	r := s.Traiter(context.Background(), essais.Requete("a.bni", 1, 0), false)
	if rcode(r) != dnsd.RcodeServFail {
		t.Errorf("rcode %d, SERVFAIL attendu", rcode(r))
	}
}

type panne struct{}

func (panne) Resoudre(context.Context, []byte) ([]byte, error) { return nil, io.ErrUnexpectedEOF }
