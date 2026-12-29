package amont_test

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"souverainnet/clients/agent/internal/amont"
	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/essais"
)

func chaine(pts amont.Points, lan ...string) *amont.Chaine {
	return &amont.Chaine{Points: func() amont.Points { return pts }, ResolveursLAN: func() []string { return lan }}
}

func doh(s *essais.ServeurDoH, spki ...string) amont.DoH {
	return amont.DoH{URL: s.URL, Client: amont.NouveauClientHTTP(s.Pool, spki, nil)}
}

// CLI-12 : DNS sur HTTPS authentifié ; l'identifiant du client est restauré dans la réponse.
func TestDoHIdentifiantRestaure(t *testing.T) {
	s := essais.NouveauServeurDoH(t)
	c := chaine(amont.Points{Mondiaux: []amont.Transport{doh(s)}})
	q := essais.Requete("a.bni", 1, 0)
	r, err := c.Resoudre(context.Background(), q)
	if err != nil || r[0] != q[0] || r[1] != q[1] || r[2]&0x80 == 0 {
		t.Fatalf("réponse : %v % x", err, r[:4])
	}
	if nom := <-s.Noms; nom != "a.bni" {
		t.Errorf("nom reçu par le point : %q", nom)
	}
}

// CLI-12 : un point dont la clé n'est pas celle de la configuration est refusé, même avec un certificat valide.
func TestEmpreinteEpinglee(t *testing.T) {
	s := essais.NouveauServeurDoH(t)
	q := essais.Requete("a.bni", 1, 0)
	if _, err := chaine(amont.Points{Mondiaux: []amont.Transport{doh(s, strings.Repeat("0", 64))}}).Resoudre(context.Background(), q); err == nil {
		t.Error("point à l'empreinte inattendue accepté")
	}
	if _, err := chaine(amont.Points{Mondiaux: []amont.Transport{doh(s, s.SPKI)}}).Resoudre(context.Background(), q); err != nil {
		t.Errorf("point à l'empreinte attendue refusé : %v", err)
	}
	// Certificat non approuvé (aucune racine fournie) : refus.
	nu := amont.DoH{URL: s.URL, Client: amont.NouveauClientHTTP(nil, nil, nil)}
	if _, err := chaine(amont.Points{Mondiaux: []amont.Transport{nu}}).Resoudre(context.Background(), q); err == nil {
		t.Error("certificat non approuvé accepté")
	}
}

// CLI-07, CLI-13 : aucun mandataire, aucune redirection, seuls les hôtes de la configuration sont joints.
func TestClientHTTPRestreint(t *testing.T) {
	var vus atomic.Int64
	mandataire := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { vus.Add(1) }))
	defer mandataire.Close()
	t.Setenv("HTTPS_PROXY", mandataire.URL)
	t.Setenv("HTTP_PROXY", mandataire.URL)
	s := essais.NouveauServeurDoH(t)
	q := essais.Requete("a.bni", 1, 0)
	if _, err := chaine(amont.Points{Mondiaux: []amont.Transport{doh(s)}}).Resoudre(context.Background(), q); err != nil {
		t.Fatal(err)
	}
	if vus.Load() != 0 {
		t.Error("le trafic a emprunté le mandataire de l'environnement")
	}
	// Hôte non autorisé : la connexion n'est même pas ouverte.
	cl := amont.NouveauClientHTTP(s.Pool, nil, func(h string) bool { return h == "autre.example" })
	if _, err := (amont.DoH{URL: s.URL, Client: cl}).Echanger(context.Background(), q); err == nil {
		t.Error("hôte hors liste autorisée joint")
	}
	// Redirection : jamais suivie.
	var cible atomic.Int64
	fin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { cible.Add(1) }))
	defer fin.Close()
	red := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, fin.URL, http.StatusFound) }))
	defer red.Close()
	pool := essais.NouveauServeurDoH(t).Pool
	pool.AddCert(red.Certificate())
	if _, err := (amont.DoH{URL: red.URL, Client: amont.NouveauClientHTTP(pool, nil, nil)}).Echanger(context.Background(), q); err == nil || cible.Load() != 0 {
		t.Errorf("redirection suivie ou acceptée (%v, %d)", err, cible.Load())
	}
}

// CLI-15, INV-08 : sans réseau mondial, repli sur le résolveur du réseau local, y compris en UDP clair.
func TestReplisSansReseauMondial(t *testing.T) {
	lan, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = lan.Close() }()
	var recus atomic.Int64
	go func() {
		b := make([]byte, 512)
		for {
			n, de, err := lan.ReadFrom(b)
			if err != nil {
				return
			}
			recus.Add(1)
			_, _ = lan.WriteTo(essais.Reponse(b[:n], 1), de)
		}
	}()
	mort := doh(essais.NouveauServeurDoH(t))
	mort.URL = "https://127.0.0.1:1/dns-query" // port fermé : réseau mondial injoignable
	horloge := time.Now()
	c := chaine(amont.Points{Mondiaux: []amont.Transport{mort}}, lan.LocalAddr().String())
	c.Maintenant = func() time.Time { return horloge }
	q := essais.Requete("boutique.bni", 1, 0)
	r, err := c.Resoudre(context.Background(), q)
	if err != nil || r[0] != q[0] || len(r) < 30 {
		t.Fatalf("pas de repli : %v", err)
	}
	if recus.Load() != 1 {
		t.Errorf("le résolveur local a reçu %d requêtes", recus.Load())
	}
	// Réseau mondial tenu pour absent pendant la pause : pas de nouvelle tentative lente.
	t0 := time.Now()
	if _, err := c.Resoudre(context.Background(), q); err != nil || time.Since(t0) > time.Second {
		t.Errorf("second repli lent ou en échec : %v %v", err, time.Since(t0))
	}
	// Le réseau mondial revient : après la pause il est de nouveau préféré.
	s := essais.NouveauServeurDoH(t)
	c2 := chaine(amont.Points{Mondiaux: []amont.Transport{doh(s)}}, lan.LocalAddr().String())
	avant := recus.Load()
	if _, err := c2.Resoudre(context.Background(), q); err != nil || recus.Load() != avant {
		t.Error("le réseau mondial sain doit être préféré au réseau local")
	}
}

// CLI-15 : les points « local » de la configuration passent avant les résolveurs découverts.
func TestPointsLocauxDeLaConfiguration(t *testing.T) {
	local := essais.NouveauServeurDoH(t)
	mort := doh(local)
	mort.URL = "https://127.0.0.1:1/x"
	c := chaine(amont.Points{Mondiaux: []amont.Transport{mort}, Locaux: []amont.Transport{doh(local)}})
	if _, err := c.Resoudre(context.Background(), essais.Requete("a.bni", 1, 0)); err != nil {
		t.Fatal(err)
	}
	if len(local.Noms) != 1 {
		t.Error("le point local de la configuration n'a pas été utilisé")
	}
}

// Une réponse qui ne répond pas à NOTRE question est rejetée (usurpation en UDP clair).
func TestReponseUsurpee(t *testing.T) {
	lan, _ := net.ListenPacket("udp", "127.0.0.1:0")
	defer func() { _ = lan.Close() }()
	go func() {
		b := make([]byte, 512)
		for {
			n, de, err := lan.ReadFrom(b)
			if err != nil {
				return
			}
			r := essais.Reponse(b[:n], 1)
			r[0] ^= 0xFF // mauvais identifiant
			_, _ = lan.WriteTo(r, de)
		}
	}()
	c := chaine(amont.Points{}, lan.LocalAddr().String())
	ctx, annuler := context.WithTimeout(context.Background(), 4*time.Second)
	defer annuler()
	if _, err := c.Resoudre(ctx, essais.Requete("a.bni", 1, 0)); err == nil {
		t.Error("réponse à l'identifiant usurpé acceptée")
	}
}

// Un point en SERVFAIL laisse la place au suivant.
func TestServfailPointSuivant(t *testing.T) {
	bon := essais.NouveauServeurDoH(t)
	sf := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/dns-message")
		b := make([]byte, 12)
		b[2], b[3], b[5] = 0x80, 2, 0
		_, _ = w.Write(b)
	}))
	defer sf.Close()
	pool := bon.Pool
	pool.AddCert(sf.Certificate())
	cl := amont.NouveauClientHTTP(pool, nil, nil)
	c := chaine(amont.Points{Mondiaux: []amont.Transport{amont.DoH{URL: sf.URL, Client: cl}, amont.DoH{URL: bon.URL, Client: cl}}})
	r, err := c.Resoudre(context.Background(), essais.Requete("a.bni", 1, 0))
	if err != nil || r[3]&0x0F != 0 {
		t.Errorf("le second point devait répondre : %v", err)
	}
}

func TestResolveursLocauxEcarteLeBouclage(t *testing.T) {
	d := t.TempDir()
	f := d + "/resolv.conf"
	if err := writeFile(f, "# test\nnameserver 127.0.0.53\nnameserver 127.0.53.1\nnameserver 192.168.1.1\nnameserver 192.168.1.1\nnameserver ::1\nnameserver fe80::1%eth0\nnameserver 10.0.0.2\nnameserver 10.0.0.3\n"); err != nil {
		t.Fatal(err)
	}
	r := amont.ResolveursLocaux(f)
	if len(r) != 3 || r[0] != "192.168.1.1:53" || r[1] != "[fe80::1]:53" || r[2] != "10.0.0.2:53" {
		t.Errorf("résolveurs locaux : %v", r)
	}
	_ = config.AdresseDefaut
}
