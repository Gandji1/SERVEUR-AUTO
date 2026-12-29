// Package essais : outils des essais (jamais lié à l'agent livré). Les clés et certificats sont fabriqués au
// moment de l'essai et jamais enregistrés dans le dépôt (aucune clé réelle, ENG-10).
package essais

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"time"

	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/signature"
)

// TB est ce que les outils d'essai exigent de leur appelant : *testing.T, ou le banc des conteneurs.
type TB interface {
	Helper()
	Fatal(args ...any)
	Fatalf(format string, args ...any)
	Cleanup(func())
}

// Cle est une paire d'essai.
type Cle struct {
	S   *signature.Signataire
	Pub []byte
}

// NouvelleCle fabrique une clé Ed25519 d'essai.
func NouvelleCle(t TB) Cle {
	t.Helper()
	s, pub, err := signature.NouveauSignataire()
	if err != nil {
		t.Fatal(err)
	}
	return Cle{S: s, Pub: pub}
}

// Signer rend la signature (base64) de contenu par les clés données, une ligne par clé.
func Signer(t TB, contenu []byte, cles ...Cle) string {
	t.Helper()
	var l []string
	for _, c := range cles {
		s, err := c.S.Signer(contenu)
		if err != nil {
			t.Fatal(err)
		}
		l = append(l, s)
	}
	return strings.Join(l, "\n")
}

// Racine fabrique une racine d'essai avec les contraintes de noms de E-18.
func Racine(t TB, extensions []string, modifier func(*x509.Certificate)) string {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	_, v4, _ := net.ParseCIDR("0.0.0.0/0")
	_, v6, _ := net.ParseCIDR("::/0")
	tpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: "Racine d'essai SouverainNet"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		PermittedDNSDomainsCritical: true, PermittedDNSDomains: append([]string{}, extensions...),
		ExcludedIPRanges:        []*net.IPNet{v4, v6},
		PermittedEmailAddresses: []string{"invalid"}, PermittedURIDomains: []string{"invalid"},
	}
	if modifier != nil {
		modifier(tpl)
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &k.PublicKey, k)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}

// Options de fabrication d'une configuration.
type Options struct {
	Serie      uint64
	Extensions []string
	Points     []config.Point
	Racines    []string
	ClesConfig []Cle
	ClesMAJ    []Cle
	Origines   []string
	Revoquees  []string
	VersionMin string
	Repli      *config.Repli
}

// Config fabrique les octets d'une configuration valide.
func Config(t TB, o Options) []byte {
	t.Helper()
	if o.Serie == 0 {
		o.Serie = 1
	}
	if o.Extensions == nil {
		o.Extensions = []string{"bni", "afriq", "zeta", "souverain"}
	}
	if o.Points == nil {
		o.Points = []config.Point{{ID: "p1", URL: "https://203.0.113.1/dns-query", Portee: "mondial"}}
	}
	pems := func(cs []Cle) []string {
		var r []string
		for _, c := range cs {
			r = append(r, string(c.Pub))
		}
		return r
	}
	c := config.Configuration{
		Version: 1, Serie: o.Serie, Emis: "2026-12-29T00:00:00Z", Extensions: o.Extensions, Resolveurs: o.Points,
		Racines: o.Racines, ClesConfiguration: pems(o.ClesConfig), ClesMiseAJour: pems(o.ClesMAJ),
		Revocations: config.Revocations{Versions: o.Revoquees, VersionMinimale: o.VersionMin},
		Sonde:       config.Sonde{Origines: o.Origines},
		Repli:       o.Repli,
	}
	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := config.Lire(b); err != nil {
		t.Fatalf("configuration d'essai invalide : %v", err)
	}
	return b
}

// Requete fabrique une requête DNS, avec EDNS0 (taille annoncée) si edns > 0.
func Requete(nom string, typ uint16, edns uint16) []byte {
	m := []byte{0xAB, 0xCD, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0}
	if edns > 0 {
		m[11] = 1
	}
	if nom != "" {
		for _, e := range strings.Split(nom, ".") {
			m = append(m, byte(len(e)))
			m = append(m, e...)
		}
	}
	m = append(m, 0, byte(typ>>8), byte(typ), 0, 1)
	if edns > 0 {
		m = append(m, 0, 0, 41, byte(edns>>8), byte(edns), 0, 0, 0, 0, 0, 0)
	}
	return m
}

// Reponse fabrique une réponse A (192.0.2.x) à req, avec n enregistrements.
func Reponse(req []byte, n int) []byte {
	fin := 12
	for req[fin] != 0 {
		fin += int(req[fin]) + 1
	}
	fin += 5
	r := append([]byte(nil), req[:fin]...)
	r[2] |= 0x80
	r[6], r[7] = byte(n>>8), byte(n)
	r[10], r[11] = 0, 0
	for i := 0; i < n; i++ {
		r = append(r, 0xC0, 0x0C, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, byte(i+1))
	}
	return r
}

// Nom lit le nom de la question d'une requête (essais).
func Nom(req []byte) string {
	var nom []string
	for i := 12; i < len(req) && req[i] != 0; i += int(req[i]) + 1 {
		nom = append(nom, string(req[i+1:i+1+int(req[i])]))
	}
	return strings.Join(nom, ".")
}

// ServeurDoH : point de résolution DoH d'essai en TLS. Il note les noms demandés.
type ServeurDoH struct {
	*httptest.Server
	Pool *x509.CertPool
	SPKI string
	Noms chan string
}

// NouveauServeurDoH démarre un serveur DoH qui répond à tout par un enregistrement A.
func NouveauServeurDoH(t TB) *ServeurDoH {
	t.Helper()
	s := &ServeurDoH{Noms: make(chan string, 1024)}
	s.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if r.Method != http.MethodPost || len(b) < 12 {
			http.Error(w, "", http.StatusBadRequest)
			return
		}
		select {
		case s.Noms <- Nom(b):
		default:
		}
		w.Header().Set("Content-Type", "application/dns-message")
		_, _ = w.Write(Reponse(b, 1))
	}))
	t.Cleanup(s.Close)
	s.Pool = x509.NewCertPool()
	s.Pool.AddCert(s.Certificate())
	h := sha256.Sum256(s.Certificate().RawSubjectPublicKeyInfo)
	s.SPKI = hex.EncodeToString(h[:])
	return s
}

// ConfigTLS rend une configuration TLS qui ne fait confiance qu'au certificat du serveur.
func (s *ServeurDoH) ConfigTLS() *tls.Config {
	return &tls.Config{RootCAs: s.Pool, MinVersion: tls.VersionTLS12}
}
