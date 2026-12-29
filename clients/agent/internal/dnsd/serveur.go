package dnsd

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"
)

// Etat est ce que l'agent sait résoudre ; il est remplacé d'un bloc au rechargement de la configuration.
type Etat struct {
	Extensions map[string]struct{}
}

// Amont résout une requête admise. Il ne reçoit JAMAIS un nom hors extensions.
type Amont interface {
	Resoudre(ctx context.Context, requete []byte) ([]byte, error)
}

// Serveur écoute en UDP et TCP sur une seule adresse de bouclage.
type Serveur struct {
	adresse netip.AddrPort
	etat    atomic.Pointer[Etat]
	amont   Amont
	delai   time.Duration
	udp     net.PacketConn
	tcp     net.Listener
	wg      sync.WaitGroup
	sem     chan struct{}
}

// ErrNonBouclage : l'agent refuse toute adresse qui n'est pas une adresse de bouclage (CLI-14).
var ErrNonBouclage = errors.New("l'agent n'écoute que sur une adresse de bouclage")

// Nouveau prépare un serveur ; adresse est un couple IP:port littéral (aucun nom, aucune résolution).
func Nouveau(adresse string, etat *Etat, amont Amont) (*Serveur, error) {
	ap, err := netip.ParseAddrPort(adresse)
	if err != nil {
		return nil, fmt.Errorf("adresse d'écoute : %w", err)
	}
	if !ap.Addr().IsLoopback() {
		return nil, fmt.Errorf("%w : %s", ErrNonBouclage, adresse)
	}
	s := &Serveur{adresse: ap, amont: amont, delai: 6 * time.Second, sem: make(chan struct{}, 128)}
	s.etat.Store(etat)
	return s, nil
}

// Remplacer substitue l'état (rechargement de la configuration).
func (s *Serveur) Remplacer(e *Etat) { s.etat.Store(e) }

// Traiter applique la politique à une requête et rend la réponse. UDP borne la taille.
func (s *Serveur) Traiter(ctx context.Context, req []byte, udp bool) []byte {
	q, err := Analyser(req)
	if err != nil {
		if len(req) >= 12 && req[2]&0x80 == 0 {
			return reponseCode(req, RcodeFormErr, 0)
		}
		return nil // ni requête ni réponse à renvoyer : on ne répond pas aux réponses
	}
	if req[2]&0x78 != 0 { // opcode ≠ QUERY
		return reponseCode(req, RcodeNotImp, q.fin)
	}
	if q.Type == 251 || q.Type == 252 { // IXFR, AXFR : jamais utiles à un résolveur de poste
		return reponseCode(req, RcodeRefused, q.fin)
	}
	e := s.etat.Load()
	if e == nil {
		return reponseCode(req, RcodeRefused, q.fin)
	}
	if _, ok := e.Extensions[q.Extension()]; !ok {
		return reponseCode(req, RcodeRefused, q.fin) // INV-02 : aucun paquet ne part, rien n'est consigné
	}
	ctx, annuler := context.WithTimeout(ctx, s.delai)
	defer annuler()
	rep, err := s.amont.Resoudre(ctx, req)
	if err != nil || len(rep) < 12 {
		return reponseCode(req, RcodeServFail, q.fin)
	}
	if udp && len(rep) > tailleUDP(req, q) {
		return tronquer(rep, req, q)
	}
	return rep
}

// Demarrer ouvre les sockets (erreur immédiate si l'adresse est occupée) et sert jusqu'à Arreter.
func (s *Serveur) Demarrer(ctx context.Context) error {
	var err error
	s.udp, err = net.ListenPacket("udp", s.adresse.String())
	if err != nil {
		return err
	}
	s.tcp, err = net.Listen("tcp", s.adresse.String())
	if err != nil {
		_ = s.udp.Close()
		return err
	}
	s.wg.Add(2)
	go s.boucleUDP(ctx)
	go s.boucleTCP(ctx)
	return nil
}

// Adresse rend l'adresse réellement écoutée (utile quand le port demandé était 0).
func (s *Serveur) Adresse() (udp, tcp string) {
	return s.udp.LocalAddr().String(), s.tcp.Addr().String()
}

// Arreter ferme les sockets et attend les requêtes en cours.
func (s *Serveur) Arreter() {
	if s.udp != nil {
		_ = s.udp.Close()
	}
	if s.tcp != nil {
		_ = s.tcp.Close()
	}
	s.wg.Wait()
}

func (s *Serveur) boucleUDP(ctx context.Context) {
	defer s.wg.Done()
	buf := make([]byte, 4096)
	for {
		n, de, err := s.udp.ReadFrom(buf)
		if err != nil {
			return
		}
		req := append([]byte(nil), buf[:n]...)
		select {
		case s.sem <- struct{}{}:
		default:
			continue // saturé : la requête est abandonnée, le client réessaiera
		}
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			defer func() { <-s.sem }()
			if rep := s.Traiter(ctx, req, true); rep != nil {
				_, _ = s.udp.WriteTo(rep, de)
			}
		}()
	}
}

func (s *Serveur) boucleTCP(ctx context.Context) {
	defer s.wg.Done()
	for {
		c, err := s.tcp.Accept()
		if err != nil {
			return
		}
		select {
		case s.sem <- struct{}{}:
		default:
			_ = c.Close()
			continue
		}
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			defer func() { <-s.sem }()
			defer func() { _ = c.Close() }()
			for {
				_ = c.SetDeadline(time.Now().Add(5 * time.Second))
				var l [2]byte
				if _, err := io.ReadFull(c, l[:]); err != nil {
					return
				}
				req := make([]byte, binary.BigEndian.Uint16(l[:]))
				if _, err := io.ReadFull(c, req); err != nil {
					return
				}
				rep := s.Traiter(ctx, req, false)
				if rep == nil {
					return
				}
				out := make([]byte, 2, 2+len(rep))
				binary.BigEndian.PutUint16(out, uint16(len(rep)))
				if _, err := c.Write(append(out, rep...)); err != nil {
					return
				}
			}
		}()
	}
}
