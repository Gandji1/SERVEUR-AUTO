package essais

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"math/big"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Passerelle est une passerelle d'accès d'essai : un vrai serveur HTTPS qui sert l'hôte d'amorçage et la sonde de
// contenus de chaque domaine donné, et qu'on peut « bloquer » par nom de serveur (SNI) pour simuler un filtrage.
type Passerelle struct {
	Adresse string
	Racines *x509.CertPool
	// Statut, s'il est non nul, remplace toute réponse (une passerelle en défaut : 503...).
	Statut  int
	ln      net.Listener
	srv     *http.Server
	mu      sync.Mutex
	bloques map[string]bool
	vus     []string
}

// NouvellePasserelle sert les noms `acces.<amorcage>` et `sonde.c.<contenus>` pour chaque paire donnée.
func NouvellePasserelle(t TB, paires ...[2]string) *Passerelle {
	t.Helper()
	caCle, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	caM := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "autorité d'essai"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	caDer, err := x509.CreateCertificate(rand.Reader, caM, caM, &caCle.PublicKey, caCle)
	if err != nil {
		t.Fatal(err)
	}
	ca, _ := x509.ParseCertificate(caDer)
	pool := x509.NewCertPool()
	pool.AddCert(ca)
	var noms []string
	for _, p := range paires {
		noms = append(noms, "acces."+p[0], "sonde.c."+p[1])
	}
	cle, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	m := &x509.Certificate{
		SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "passerelle d'essai"}, DNSNames: noms,
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour), KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, m, ca, &cle.PublicKey, caCle)
	if err != nil {
		t.Fatal(err)
	}
	p := &Passerelle{Racines: pool, bloques: map[string]bool{}}
	cfg := &tls.Config{
		Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: cle}},
		GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
			p.mu.Lock()
			defer p.mu.Unlock()
			p.vus = append(p.vus, h.ServerName)
			if p.bloques[h.ServerName] {
				return nil, errors.New("nom bloqué")
			}
			return nil, nil
		},
	}
	p.ln, err = tls.Listen("tcp", "127.0.0.1:0", cfg)
	if err != nil {
		t.Fatal(err)
	}
	p.Adresse = p.ln.Addr().String()
	p.srv = &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if p.Statut != 0 {
			w.WriteHeader(p.Statut)
			return
		}
		switch {
		case strings.HasPrefix(r.Host, "acces.") && r.URL.Path == "/amorcage.json.sha256":
			_, _ = w.Write([]byte("00  amorcage.json\n"))
		case strings.HasPrefix(r.Host, "sonde.c."):
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	})}
	go func() { _ = p.srv.Serve(p.ln) }()
	t.Cleanup(func() { _ = p.srv.Close() })
	return p
}

// Bloquer refuse les connexions dont le nom de serveur est l'un de ces noms.
func (p *Passerelle) Bloquer(noms ...string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, n := range noms {
		p.bloques[n] = true
	}
}

// Vus rend les noms de serveur présentés, dans l'ordre.
func (p *Passerelle) Vus() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.vus...)
}
