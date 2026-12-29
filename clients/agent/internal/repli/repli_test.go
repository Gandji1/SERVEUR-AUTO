package repli

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"errors"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/essais"
	"souverainnet/clients/agent/internal/signature"
)

// Domaines d'essai : deux bureaux, deux extensions publiques, hors extensions de l'écosystème.
var (
	domA = config.DomaineRepli{Amorcage: "amorcage-a.net", Contenus: "contenus-a.net", Bureau: "Bureau A"}
	domB = config.DomaineRepli{Amorcage: "amorcage-b.org", Contenus: "contenus-b.org", Bureau: "Bureau B"}
)

// passerelle d'essai : un serveur HTTPS réel qui sert les hôtes d'amorçage et de sonde des domaines qu'on ne bloque pas.
type passerelle struct {
	ln       net.Listener
	addr     string
	mu       sync.Mutex
	bloques  map[string]bool // noms de serveur (SNI) refusés : blocage par nom
	connexes []string        // SNI vus, dans l'ordre
}

func (p *passerelle) bloquer(h ...string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, x := range h {
		p.bloques[x] = true
	}
}

func (p *passerelle) vus() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.connexes...)
}

func autorite(t *testing.T) (*x509.Certificate, *ecdsa.PrivateKey, *x509.CertPool) {
	t.Helper()
	cle, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	m := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "autorité d'essai"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, m, m, &cle.PublicKey, cle)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := x509.ParseCertificate(der)
	pool := x509.NewCertPool()
	pool.AddCert(c)
	return c, cle, pool
}

func nouvellePasserelle(t *testing.T, ca *x509.Certificate, caCle *ecdsa.PrivateKey, domaines ...config.DomaineRepli) *passerelle {
	t.Helper()
	var noms []string
	for _, d := range domaines {
		noms = append(noms, "acces."+d.Amorcage, "sonde.c."+d.Contenus)
	}
	cle, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	m := &x509.Certificate{
		SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "passerelle d'essai"}, DNSNames: noms,
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, m, ca, &cle.PublicKey, caCle)
	if err != nil {
		t.Fatal(err)
	}
	p := &passerelle{bloques: map[string]bool{}}
	cfg := &tls.Config{
		Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: cle}},
		GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
			p.mu.Lock()
			defer p.mu.Unlock()
			p.connexes = append(p.connexes, h.ServerName)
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
	p.addr = p.ln.Addr().String()
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.Host, "acces.") && r.URL.Path == "/amorcage.json.sha256":
			_, _ = w.Write([]byte("00  amorcage.json\n"))
		case strings.HasPrefix(r.Host, "sonde.c."):
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	})}
	go func() { _ = srv.Serve(p.ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return p
}

// adresseMorte : un port sur lequel personne n'écoute (blocage par port).
func adresseMorte(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	a := l.Addr().String()
	_ = l.Close()
	return a
}

func chaine(plan *config.Repli, pool *x509.CertPool) *Chaine {
	return &Chaine{Plan: plan, Racines: pool, Delai: 800 * time.Millisecond}
}

func sequence(es []Essai) []Etape {
	var s []Etape
	for _, e := range es {
		if len(s) == 0 || s[len(s)-1] != e.Etape {
			s = append(s, e.Etape)
		}
	}
	return s
}

func egal(a, b []Etape) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestCLI28_OrdreExactDeLaChaine(t *testing.T) {
	if !egal(Ordre[:], []Etape{Relais, DNSChiffre443, SecondDomaine, HorsLigne}) {
		t.Fatalf("l'ordre de CLI-28 est : relais de la passerelle, DNS chiffré 443, second domaine, hors ligne ; obtenu %v", Ordre)
	}
}

// Tout est bloqué sauf la distribution hors ligne : les étapes sont essayées dans l'ordre exigé, aucune n'est sautée.
func TestCLI28_BlocageTotalChaineObserveeDansLOrdre(t *testing.T) {
	plan := &config.Repli{Passerelles: []string{adresseMorte(t), adresseMorte(t)}, Domaines: []config.DomaineRepli{domA, domB}}
	var appels []string
	c := chaine(plan, nil)
	c.Resoudre = func(context.Context, string) ([]netip.Addr, error) {
		appels = append(appels, "dns")
		return nil, errors.New("port 443 bloqué")
	}
	c.ChargerHorsLigne = func(context.Context) ([]config.DomaineRepli, error) {
		appels = append(appels, "hors-ligne")
		return nil, ErrAucunFichier
	}
	res, err := c.Atteindre(context.Background(), "boutique.bni")
	if !errors.Is(err, ErrBloque) {
		t.Fatalf("attendu ErrBloque, obtenu %v", err)
	}
	if got := sequence(res.Essais); !egal(got, []Etape{Relais, DNSChiffre443, SecondDomaine, HorsLigne}) {
		t.Fatalf("ordre observé %v", got)
	}
	// Le relais du domaine principal essaie chacune des deux adresses avant l'étape 2.
	var r1, r3 int
	for _, e := range res.Essais {
		switch e.Etape {
		case Relais:
			r1++
			if !strings.HasPrefix(e.Cible, domA.Amorcage) {
				t.Errorf("l'étape 1 emploie le domaine PRINCIPAL, pas %s", e.Cible)
			}
		case SecondDomaine:
			r3++
			if !strings.HasPrefix(e.Cible, domB.Amorcage) {
				t.Errorf("l'étape 3 emploie le SECOND domaine, pas %s", e.Cible)
			}
		}
	}
	if r1 != 2 || r3 != 2 {
		t.Fatalf("chaque adresse de passerelle doit être essayée : étape 1 : %d, étape 3 : %d", r1, r3)
	}
	if len(appels) != 2 || appels[0] != "dns" || appels[1] != "hors-ligne" {
		t.Fatalf("appels %v", appels)
	}
	if strings.Contains(strings.ToLower(ErrBloque.Error()), "garanti") && !strings.Contains(ErrBloque.Error(), "blocage déterminé") {
		t.Fatal("aucune promesse de contournement")
	}
}

func TestCLI28_Etape1ReussitLesSuivantesNeSontPasEssayees(t *testing.T) {
	ca, cle, pool := autorite(t)
	g := nouvellePasserelle(t, ca, cle, domA, domB)
	plan := &config.Repli{Passerelles: []string{g.addr, adresseMorte(t)}, Domaines: []config.DomaineRepli{domA, domB}}
	c := chaine(plan, pool)
	dns := 0
	c.Resoudre = func(context.Context, string) ([]netip.Addr, error) { dns++; return nil, errors.New("non") }
	res, err := c.Atteindre(context.Background(), "boutique.bni")
	if err != nil || res.Etape != Relais {
		t.Fatalf("res=%v err=%v", res, err)
	}
	if dns != 0 {
		t.Fatal("le DNS chiffré ne doit pas être essayé quand le relais répond")
	}
	if res.URL != "https://acces.amorcage-a.net/ouvrir/boutique.bni" {
		t.Fatalf("url %s", res.URL)
	}
}

func TestCLI28_Etape1BloqueeParLeNomLeDNSChiffreRepond(t *testing.T) {
	ca, cle, pool := autorite(t)
	g := nouvellePasserelle(t, ca, cle, domA, domB)
	g.bloquer("acces."+domA.Amorcage, "sonde.c."+domA.Contenus)
	plan := &config.Repli{Passerelles: []string{g.addr, g.addr}, Domaines: []config.DomaineRepli{domA, domB}}
	// Deux fois la même adresse n'est pas une configuration valide (voir config) : ici on teste seulement la chaîne.
	plan.Passerelles = []string{g.addr, g.addr}
	c := chaine(plan, pool)
	c.Resoudre = func(_ context.Context, nom string) ([]netip.Addr, error) {
		if nom != "boutique.bni" {
			t.Errorf("nom %s", nom)
		}
		return []netip.Addr{netip.MustParseAddr("203.0.113.7")}, nil
	}
	res, err := c.Atteindre(context.Background(), "boutique.bni")
	if err != nil || res.Etape != DNSChiffre443 || len(res.Adresses) != 1 {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if got := sequence(res.Essais); !egal(got, []Etape{Relais, DNSChiffre443}) {
		t.Fatalf("ordre %v", got)
	}
	for _, sni := range g.vus() {
		if sni == "acces."+domB.Amorcage {
			t.Fatal("le second domaine ne doit pas être joint tant que le DNS chiffré répond")
		}
	}
}

func TestCLI28_Etape3SecondDomaineQuandLePremierEtLeDNSSontBloques(t *testing.T) {
	ca, cle, pool := autorite(t)
	g := nouvellePasserelle(t, ca, cle, domA, domB)
	g.bloquer("acces."+domA.Amorcage, "sonde.c."+domA.Contenus)
	plan := &config.Repli{Passerelles: []string{g.addr, adresseMorte(t)}, Domaines: []config.DomaineRepli{domA, domB}}
	c := chaine(plan, pool)
	c.Resoudre = func(context.Context, string) ([]netip.Addr, error) { return nil, errors.New("443 bloqué") }
	res, err := c.Atteindre(context.Background(), "boutique.bni")
	if err != nil || res.Etape != SecondDomaine {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if res.URL != "https://acces.amorcage-b.org/ouvrir/boutique.bni" {
		t.Fatalf("url %s", res.URL)
	}
	if got := sequence(res.Essais); !egal(got, []Etape{Relais, DNSChiffre443, SecondDomaine}) {
		t.Fatalf("ordre %v", got)
	}
}

func TestCLI21_UneAdresseDePasserelleMorteLaSuivanteServ(t *testing.T) {
	ca, cle, pool := autorite(t)
	g := nouvellePasserelle(t, ca, cle, domA, domB)
	morte := adresseMorte(t)
	plan := &config.Repli{Passerelles: []string{morte, g.addr}, Domaines: []config.DomaineRepli{domA, domB}}
	res, err := chaine(plan, pool).Atteindre(context.Background(), "boutique.bni")
	if err != nil || res.Etape != Relais {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if res.Essais[0].Succes || !strings.HasSuffix(res.Essais[0].Cible, morte) {
		t.Fatalf("la première adresse (morte) doit être essayée d'abord : %+v", res.Essais[0])
	}
	if !res.Essais[len(res.Essais)-1].Succes {
		t.Fatal("la seconde adresse doit servir")
	}
}

func TestCLI21_ECHInvalideRepliSansECHEtLeDit(t *testing.T) {
	ca, cle, pool := autorite(t)
	g := nouvellePasserelle(t, ca, cle, domA, domB)
	plan := &config.Repli{Passerelles: []string{g.addr, adresseMorte(t)}, Domaines: []config.DomaineRepli{domA, domB},
		ECH: base64.StdEncoding.EncodeToString([]byte("liste ECH invalide"))}
	res, err := chaine(plan, pool).Atteindre(context.Background(), "boutique.bni")
	if err != nil || res.Etape != Relais {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if !res.Essais[0].AvecECH || res.Essais[0].Succes {
		t.Fatalf("ECH essayé d'abord, et refusé : %+v", res.Essais[0])
	}
	dernier := res.Essais[len(res.Essais)-1]
	if dernier.AvecECH || !dernier.Succes {
		t.Fatalf("repli sans ECH, déclaré comme tel : %+v", dernier)
	}
}

func TestCLI21_SansListeECHAucuneTentativeECH(t *testing.T) {
	c := chaine(&config.Repli{}, nil)
	if v := c.variantesECH(); len(v) != 1 || v[0] {
		t.Fatalf("sans liste ECH, une seule variante, sans ECH : %v", v)
	}
	c.Plan.ECH = base64.StdEncoding.EncodeToString([]byte("x"))
	if v := c.variantesECH(); len(v) != 2 || !v[0] || v[1] {
		t.Fatalf("ECH d'abord puis sans : %v", v)
	}
	tc, err := c.configTLS("acces.exemple.net", true)
	if err != nil || string(tc.EncryptedClientHelloConfigList) != "x" || tc.ServerName != "acces.exemple.net" {
		t.Fatalf("configuration ECH non transmise à TLS : %v %v", tc, err)
	}
}

func TestCLI05_NomAccepteSeulementUnNomSansCaractereDeChemin(t *testing.T) {
	c := chaine(&config.Repli{Domaines: []config.DomaineRepli{domA, domB}}, nil)
	for _, mauvais := range []string{"../etc/passwd", "a.bni/../x", "https://evil.example", "boutique", "a..bni", "BNI.Boutique", "a b.bni", ".bni", "x.bni/"} {
		if _, err := c.Atteindre(context.Background(), mauvais); err == nil || errors.Is(err, ErrBloque) {
			t.Errorf("%q devait être refusé avant tout accès réseau, obtenu %v", mauvais, err)
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Étape 4 : distribution hors ligne.
// ---------------------------------------------------------------------------------------------------------------

func fichierHorsLigne(t *testing.T, cle essais.Cle, serie int, domaines string, alterer bool) string {
	t.Helper()
	d := t.TempDir()
	doc := []byte(`{"version":1,"serie":` + itoa(serie) + `,"domaines":[` + domaines + `]}`)
	sig := essais.Signer(t, doc, cle)
	if alterer {
		doc = append(doc[:len(doc)-2], []byte(` ]}`)...)
	}
	for f, c := range map[string][]byte{"amorcage.json": doc, "amorcage.json.sig": []byte(sig)} {
		if err := os.WriteFile(filepath.Join(d, f), c, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return d
}

func itoa(n int) string { return strconv.Itoa(n) }

func clesDe(c essais.Cle) ([]signature.Cle, error) { return signature.LireCles(c.Pub) }

const troisDomaines = `{"role":"amorcage","domaine":"amorcage-a.net","bureau":"Bureau A","etat":"actif"},
{"role":"amorcage","domaine":"amorcage-b.org","bureau":"Bureau B","etat":"actif"},
{"role":"amorcage","domaine":"amorcage-c.info","bureau":"Bureau C","etat":"actif"},
{"role":"contenus","domaine":"contenus-a.net","bureau":"Bureau A","etat":"actif"},
{"role":"contenus_secours","domaine":"contenus-b.org","bureau":"Bureau B","etat":"actif"}`

func TestCLI03_FichierHorsLigneSigneNommeUnTroisiemeDomaine(t *testing.T) {
	cle := essais.NouvelleCle(t)
	dossier := fichierHorsLigne(t, cle, 3, troisDomaines, false)
	cles, _ := clesDe(cle)
	ds, serie, err := LireFichierSigne(dossier, cles, map[string]struct{}{"bni": {}})
	if err != nil || serie != 3 || len(ds) != 3 || ds[2].Amorcage != "amorcage-c.info" {
		t.Fatalf("ds=%v serie=%d err=%v", ds, serie, err)
	}
}

func TestCLI03_FichierHorsLigneAltereOuSigneParUneAutreCleRefuse(t *testing.T) {
	cle, autre := essais.NouvelleCle(t), essais.NouvelleCle(t)
	cles, _ := clesDe(cle)
	if _, _, err := LireFichierSigne(fichierHorsLigne(t, cle, 3, troisDomaines, true), cles, nil); err == nil {
		t.Fatal("un fichier altéré doit être refusé")
	}
	if _, _, err := LireFichierSigne(fichierHorsLigne(t, autre, 3, troisDomaines, false), cles, nil); err == nil {
		t.Fatal("un fichier signé par une autre clé doit être refusé")
	}
	d := fichierHorsLigne(t, cle, 3, troisDomaines, false)
	if err := os.WriteFile(filepath.Join(d, "amorcage.json.sha256"), []byte(strings.Repeat("0", 64)+"  amorcage.json\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := LireFichierSigne(d, cles, nil); err == nil {
		t.Fatal("une empreinte différente doit être refusée (CLI-03)")
	}
}

func TestCLI03_FichierHorsLigneRetourEnArriereEtExtensionSouverainesRefuses(t *testing.T) {
	cle := essais.NouvelleCle(t)
	cles, _ := clesDe(cle)
	d := fichierHorsLigne(t, cle, 5, troisDomaines, false)
	if _, serie, err := LireFichierSigne(d, cles, nil); err != nil || MemoriserSerie(d, serie) != nil {
		t.Fatal(err)
	}
	vieux := fichierHorsLigne(t, cle, 4, troisDomaines, false)
	if err := os.WriteFile(filepath.Join(d, "serie-vue"), []byte("5\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"amorcage.json", "amorcage.json.sig"} {
		b, _ := os.ReadFile(filepath.Join(vieux, f))
		_ = os.WriteFile(filepath.Join(d, f), b, 0o600)
	}
	if _, _, err := LireFichierSigne(d, cles, nil); err == nil || !strings.Contains(err.Error(), "plus ancien") {
		t.Fatalf("série 4 après 5 : %v", err)
	}
	sous := fichierHorsLigne(t, cle, 2, `{"role":"amorcage","domaine":"x.bni","bureau":"A","etat":"actif"}`, false)
	if _, _, err := LireFichierSigne(sous, cles, map[string]struct{}{"bni": {}}); err == nil {
		t.Fatal("un domaine sous une extension de l'écosystème ne peut pas servir d'amorçage")
	}
}

func TestCLI28_Etape4DomaineNouveauDuFichierSigneAtteint(t *testing.T) {
	ca, cle, pool := autorite(t)
	domC := config.DomaineRepli{Amorcage: "amorcage-c.info", Contenus: "contenus-b.org", Bureau: "Bureau C"}
	g := nouvellePasserelle(t, ca, cle, domA, domB, domC)
	// Les deux domaines connus sont bloqués par leur nom ; le troisième ne l'est pas.
	g.bloquer("acces."+domA.Amorcage, "sonde.c."+domA.Contenus, "acces."+domB.Amorcage)
	plan := &config.Repli{Passerelles: []string{g.addr, adresseMorte(t)}, Domaines: []config.DomaineRepli{domA, domB}}
	c := chaine(plan, pool)
	c.Resoudre = func(context.Context, string) ([]netip.Addr, error) { return nil, errors.New("443 bloqué") }
	c.ChargerHorsLigne = func(context.Context) ([]config.DomaineRepli, error) {
		return []config.DomaineRepli{domA, domB, domC}, nil
	}
	res, err := c.Atteindre(context.Background(), "boutique.bni")
	if err != nil || res.Etape != HorsLigne || res.URL != "https://acces.amorcage-c.info/ouvrir/boutique.bni" {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if got := sequence(res.Essais); !egal(got, []Etape{Relais, DNSChiffre443, SecondDomaine, HorsLigne}) {
		t.Fatalf("ordre %v", got)
	}
}

func TestCLI28_Etape4AucunFichierOuFichierInvalideEstDit(t *testing.T) {
	plan := &config.Repli{Passerelles: []string{adresseMorte(t), adresseMorte(t)}, Domaines: []config.DomaineRepli{domA, domB}}
	c := chaine(plan, nil)
	c.ChargerHorsLigne = func(context.Context) ([]config.DomaineRepli, error) { return nil, ErrAucunFichier }
	res, err := c.Atteindre(context.Background(), "boutique.bni")
	if !errors.Is(err, ErrBloque) {
		t.Fatal(err)
	}
	dernier := res.Essais[len(res.Essais)-1]
	if dernier.Etape != HorsLigne || dernier.Succes || !strings.Contains(dernier.Detail, "aucun fichier") {
		t.Fatalf("%+v", dernier)
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Étape 2 : DNS chiffré, port 443.
// ---------------------------------------------------------------------------------------------------------------

func TestCLI28_Points443IgnoreLesAutresPortsEtLesPointsLocaux(t *testing.T) {
	cfg := &config.Configuration{Resolveurs: []config.Point{
		{ID: "a", URL: "https://203.0.113.1/dns-query", Portee: "mondial"},
		{ID: "b", URL: "https://203.0.113.2:8443/dns-query", Portee: "mondial"},
		{ID: "c", URL: "https://203.0.113.3:443/dns-query", Portee: "mondial"},
		{ID: "d", URL: "https://10.0.0.5/dns-query", Portee: "local"},
	}}
	pts := Points443(cfg, func(config.Point) *http.Client { return &http.Client{} })
	if len(pts) != 2 {
		t.Fatalf("2 points sur le port 443 attendus, obtenu %d", len(pts))
	}
}

func TestCLI28_ResolutionChiffreeRendLesAdressesA(t *testing.T) {
	req, err := requeteA("boutique.bni")
	if err != nil {
		t.Fatal(err)
	}
	rep := essais.Reponse(req, 2)
	ad, err := adressesDe(req, rep)
	if err != nil || len(ad) != 2 {
		t.Fatalf("%v %v", ad, err)
	}
	if _, err := requeteA("a..bni"); err == nil {
		t.Fatal("étiquette vide refusée")
	}
	refus := append([]byte(nil), rep...)
	refus[3] = (refus[3] &^ 0x0F) | 5 // REFUSED : le résolveur bloque
	if _, err := adressesDe(req, refus); err == nil {
		t.Fatal("REFUSED n'est pas une réponse exploitable")
	}
}

// Une passerelle qui répond mais n'est pas un relais (503, 404) n'est pas atteinte : seule la réponse attendue compte.
func TestCLI28_PasserelleEnDefautNEstPasUnRelais(t *testing.T) {
	g := essais.NouvellePasserelle(t, [2]string{domA.Amorcage, domA.Contenus}, [2]string{domB.Amorcage, domB.Contenus})
	g.Statut = http.StatusServiceUnavailable
	plan := &config.Repli{Passerelles: []string{g.Adresse, adresseMorte(t)}, Domaines: []config.DomaineRepli{domA, domB}}
	res, err := chaine(plan, g.Racines).Atteindre(context.Background(), "boutique.bni")
	if !errors.Is(err, ErrBloque) {
		t.Fatalf("une passerelle qui répond 503 ne doit pas être prise pour un relais : %+v %v", res, err)
	}
	if !strings.Contains(res.Essais[0].Detail, "503") {
		t.Fatalf("%+v", res.Essais[0])
	}
}
