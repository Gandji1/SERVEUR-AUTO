// essai-banc : banc d'essai des conteneurs (jamais installé chez les utilisateurs). Rôles : préparer les clés et la
// configuration d'essai, jouer le point de résolution HTTPS, jouer le résolveur du réseau local, interroger, et
// capturer le réseau. Les clés sont fabriquées à chaque essai : aucune clé réelle (ENG-10).
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/pem"
	"flag"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/essais"
)

type tb struct{}

func (tb) Helper()                   {}
func (tb) Fatal(a ...any)            { log.Fatal(a...) }
func (tb) Fatalf(f string, a ...any) { log.Fatalf(f, a...) }
func (tb) Cleanup(func())            {}

func main() {
	if len(os.Args) < 2 {
		log.Fatal("rôle attendu : preparer|amont|lan|requete|capture")
	}
	args := os.Args[2:]
	switch os.Args[1] {
	case "preparer":
		preparer(args)
	case "certifier-passerelle":
		certifierPasserelle(args)
	case "passerelle":
		passerelle(args)
	case "amont":
		amont(args)
	case "lan":
		lan(args)
	case "requete":
		requete(args)
	case "capture":
		capture(args)
	default:
		log.Fatal("rôle inconnu")
	}
}

func ecrire(dir, nom string, contenu []byte) {
	if err := os.WriteFile(filepath.Join(dir, nom), contenu, 0o644); err != nil {
		log.Fatal(err)
	}
}

func preparer(args []string) {
	fs := flag.NewFlagSet("preparer", flag.ExitOnError)
	dir := fs.String("sortie", "", "dossier")
	ip := fs.String("amont", "", "adresse IP du point de résolution")
	ext := fs.String("extensions", "bni,afriq,zeta,souverain", "extensions")
	origine := fs.String("origine", "https://acces.exemple.test", "origine d'amorçage de la sonde")
	_ = fs.Parse(args)
	t := tb{}
	k := essais.NouvelleCle(t)
	priv, _ := k.S.PEMPrive()
	ecrire(*dir, "cle.pem", priv)
	ecrire(*dir, "cle.pub.pem", k.Pub)
	exts := strings.Split(*ext, ",")
	racine := essais.Racine(t, exts, nil)
	ecrire(*dir, "racine.pem", []byte(racine))
	b := essais.Config(t, essais.Options{
		Serie: 1, Extensions: exts, ClesConfig: []essais.Cle{k}, ClesMAJ: []essais.Cle{k}, Racines: []string{racine},
		Points:   []config.Point{{ID: "doh", URL: "https://" + *ip + "/dns-query", Portee: "mondial"}},
		Origines: []string{*origine},
	})
	ecrire(*dir, "configuration.json", b)
	ecrire(*dir, "configuration.json.sig", []byte(essais.Signer(t, b, k)+"\n"))
	// Certificat du point de résolution : autorité d'essai propre au serveur, jamais dans la configuration.
	ca, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tplCA := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Autorité d'essai du banc"}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(24 * time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	caDER, _ := x509.CreateCertificate(rand.Reader, tplCA, tplCA, &ca.PublicKey, ca)
	caCert, _ := x509.ParseCertificate(caDER)
	srv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "point de résolution d'essai"}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(24 * time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses: []net.IP{net.ParseIP(*ip)}}
	der, _ := x509.CreateCertificate(rand.Reader, tpl, caCert, &srv.PublicKey, ca)
	ecrire(*dir, "ca-serveur.pem", pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}))
	ecrire(*dir, "serveur.pem", pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
	kd, _ := x509.MarshalPKCS8PrivateKey(srv)
	ecrire(*dir, "serveur.key", pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: kd}))
}

type journal struct {
	mu sync.Mutex
	f  *os.File
}

func ouvrir(chemin string) *journal {
	f, err := os.OpenFile(chemin, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		log.Fatal(err)
	}
	return &journal{f: f}
}
func (j *journal) ecrire(l string) { j.mu.Lock(); defer j.mu.Unlock(); _, _ = fmt.Fprintln(j.f, l) }

func amont(args []string) {
	fs := flag.NewFlagSet("amont", flag.ExitOnError)
	ecoute := fs.String("ecoute", ":443", "adresse")
	dir := fs.String("dossier", "", "dossier de préparation")
	_ = fs.Parse(args)
	noms, req := ouvrir(filepath.Join(*dir, "noms-doh.log")), ouvrir(filepath.Join(*dir, "requetes-https.log"))
	evt := ouvrir(filepath.Join(*dir, "evenements.log")) // T4-06 : journal commun horodaté des serveurs d'essai
	mux := http.NewServeMux()
	mux.HandleFunc("/dns-query", func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(io.LimitReader(r.Body, 65535))
		if r.Method != http.MethodPost || len(b) < 12 {
			http.Error(w, "", http.StatusBadRequest)
			return
		}
		noms.ecrire(essais.Nom(b))
		evt.ecrire(fmt.Sprintf("%d doh %s", time.Now().UnixNano(), essais.Nom(b)))
		w.Header().Set("Content-Type", "application/dns-message")
		_, _ = w.Write(essais.Reponse(b, 1))
	})
	www := http.FileServer(http.Dir(filepath.Join(*dir, "www")))
	mux.Handle("/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var en []string
		for k := range r.Header {
			en = append(en, k)
		}
		req.ecrire(r.Method + " " + r.URL.String() + " en-têtes=" + strings.Join(en, ","))
		www.ServeHTTP(w, r)
	}))
	cert, err := tls.LoadX509KeyPair(filepath.Join(*dir, "serveur.pem"), filepath.Join(*dir, "serveur.key"))
	if err != nil {
		log.Fatal(err)
	}
	s := &http.Server{Addr: *ecoute, Handler: mux, TLSConfig: &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}}
	log.Fatal(s.ListenAndServeTLS("", ""))
}

func lan(args []string) {
	fs := flag.NewFlagSet("lan", flag.ExitOnError)
	ecoute := fs.String("ecoute", ":53", "adresse")
	dir := fs.String("dossier", "", "dossier")
	refuser := fs.String("refuser-extensions", "", "extensions que ce résolveur REFUSE (blocage local des noms, CLI-28)")
	journalNom := fs.String("journal", "noms-lan.log", "nom du journal des noms reçus")
	_ = fs.Parse(args)
	noms := ouvrir(filepath.Join(*dir, *journalNom))
	bloquees := map[string]bool{}
	for _, e := range strings.Split(*refuser, ",") {
		if e != "" {
			bloquees[e] = true
		}
	}
	reponse := func(q []byte) []byte {
		n := essais.Nom(q)
		if bloquees[n[strings.LastIndex(n, ".")+1:]] {
			r := essais.Reponse(q, 0)
			r[3] = r[3]&0xF0 | 5 // REFUSED : le résolveur local refuse les noms hors de la racine de l'ICANN
			return r
		}
		return essais.Reponse(q, 1)
	}
	pc, err := net.ListenPacket("udp", *ecoute)
	if err != nil {
		log.Fatal(err)
	}
	tl, err := net.Listen("tcp", *ecoute)
	if err != nil {
		log.Fatal(err)
	}
	go func() {
		for {
			c, err := tl.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = c.Close() }()
				var l [2]byte
				if _, err := io.ReadFull(c, l[:]); err != nil {
					return
				}
				q := make([]byte, binary.BigEndian.Uint16(l[:]))
				if _, err := io.ReadFull(c, q); err != nil || len(q) < 13 {
					return
				}
				noms.ecrire(essais.Nom(q))
				r := reponse(q)
				_, _ = c.Write(append([]byte{byte(len(r) >> 8), byte(len(r))}, r...))
			}()
		}
	}()
	b := make([]byte, 1500)
	for {
		n, de, err := pc.ReadFrom(b)
		if err != nil {
			log.Fatal(err)
		}
		if n < 13 {
			continue
		}
		noms.ecrire(essais.Nom(b[:n]))
		_, _ = pc.WriteTo(reponse(b[:n]), de)
	}
}

func requete(args []string) {
	fs := flag.NewFlagSet("requete", flag.ExitOnError)
	serveur := fs.String("serveur", "", "adresse:port")
	sport := fs.Int("port-source", 0, "port source UDP")
	noms := fs.String("noms", "", "noms séparés par des virgules")
	_ = fs.Parse(args)
	for _, nom := range strings.Split(*noms, ",") {
		d := net.Dialer{LocalAddr: &net.UDPAddr{Port: *sport}, Timeout: 8 * time.Second}
		c, err := d.Dial("udp", *serveur)
		if err != nil {
			log.Fatal(err)
		}
		_ = c.SetDeadline(time.Now().Add(15 * time.Second))
		_, _ = c.Write(essais.Requete(nom, 1, 0))
		b := make([]byte, 1500)
		n, err := c.Read(b)
		_ = c.Close()
		if err != nil || n < 12 {
			fmt.Printf("%s SANS-REPONSE 0\n", nom)
			continue
		}
		fmt.Printf("%s %d %d\n", nom, b[3]&0x0F, int(b[6])<<8|int(b[7]))
	}
}

// certifierPasserelle fabrique l'autorité et le certificat d'une passerelle d'essai pour les noms donnés.
func certifierPasserelle(args []string) {
	fs := flag.NewFlagSet("certifier-passerelle", flag.ExitOnError)
	dir := fs.String("sortie", "", "dossier")
	noms := fs.String("noms", "", "noms de serveur, séparés par des virgules")
	_ = fs.Parse(args)
	ca, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tplCA := &x509.Certificate{SerialNumber: big.NewInt(11), Subject: pkix.Name{CommonName: "Autorité des passerelles d'essai"}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(24 * time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	caDER, _ := x509.CreateCertificate(rand.Reader, tplCA, tplCA, &ca.PublicKey, ca)
	caCert, _ := x509.ParseCertificate(caDER)
	srv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(12), Subject: pkix.Name{CommonName: "passerelle d'essai"}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(24 * time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames: strings.Split(*noms, ",")}
	der, _ := x509.CreateCertificate(rand.Reader, tpl, caCert, &srv.PublicKey, ca)
	ecrire(*dir, "ca-passerelle.pem", pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}))
	ecrire(*dir, "passerelle.pem", pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
	kd, _ := x509.MarshalPKCS8PrivateKey(srv)
	ecrire(*dir, "passerelle.key", pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: kd}))
}

// passerelle joue une passerelle d'accès : elle sert `acces.<domaine>/amorcage.json.sha256` et `sonde.c.<domaine>` (204).
// Les noms listés dans <dossier>/bloques.txt (relu à chaque connexion) sont REFUSÉS au nom de serveur (SNI) : filtrage
// par nom. Chaque connexion est consignée dans evenements.log avec l'heure, pour prouver l'ordre des étapes.
func passerelle(args []string) {
	fs := flag.NewFlagSet("passerelle", flag.ExitOnError)
	ecoute := fs.String("ecoute", ":443", "adresse")
	dir := fs.String("dossier", "", "dossier")
	etiquette := fs.String("etiquette", "p", "étiquette de cette passerelle dans le journal")
	_ = fs.Parse(args)
	evt := ouvrir(filepath.Join(*dir, "evenements.log"))
	cert, err := tls.LoadX509KeyPair(filepath.Join(*dir, "passerelle.pem"), filepath.Join(*dir, "passerelle.key"))
	if err != nil {
		log.Fatal(err)
	}
	cfg := &tls.Config{
		Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12,
		GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
			b, _ := os.ReadFile(filepath.Join(*dir, "bloques.txt"))
			for _, l := range strings.Fields(string(b)) {
				if l == h.ServerName {
					evt.ecrire(fmt.Sprintf("%d passerelle %s sni=%s refuse", time.Now().UnixNano(), *etiquette, h.ServerName))
					return nil, fmt.Errorf("nom bloqué")
				}
			}
			evt.ecrire(fmt.Sprintf("%d passerelle %s sni=%s accepte", time.Now().UnixNano(), *etiquette, h.ServerName))
			return nil, nil
		},
	}
	mux := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.Host, "acces.") && r.URL.Path == "/amorcage.json.sha256":
			_, _ = w.Write([]byte("00  amorcage.json\n"))
		case strings.HasPrefix(r.Host, "sonde.c."):
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	})
	s := &http.Server{Addr: *ecoute, Handler: mux, TLSConfig: cfg}
	log.Fatal(s.ListenAndServeTLS("", ""))
}
