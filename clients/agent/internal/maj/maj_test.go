package maj_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"souverainnet/clients/agent/internal/essais"
	"souverainnet/clients/agent/internal/maj"
	"souverainnet/clients/agent/internal/signature"
	"souverainnet/clients/agent/internal/version"
)

type banc struct {
	t      *testing.T
	m      *maj.Magasin
	cle    essais.Cle
	cles   []signature.Cle
	srv    *httptest.Server
	paquet map[string][]byte
}

func nouveau(t *testing.T) *banc {
	t.Helper()
	k := essais.NouvelleCle(t)
	cles, err := signature.LireCles(k.Pub)
	if err != nil {
		t.Fatal(err)
	}
	b := &banc{t: t, m: &maj.Magasin{Dir: t.TempDir(), Binaire: "souverain-agent"}, cle: k, cles: cles, paquet: map[string][]byte{}}
	b.srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c, ok := b.paquet[r.URL.Path]; ok {
			_, _ = w.Write(c)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(b.srv.Close)
	return b
}

func (b *banc) client() *http.Client { return b.srv.Client() }

// manifeste fabrique un manifeste pour linux-amd64 dont le binaire est `contenu`.
func (b *banc) manifeste(serie uint64, vers string, contenu []byte, revoquees ...string) ([]byte, string) {
	h := sha256.Sum256(contenu)
	b.paquet["/"+vers+"/souverain-agent"] = contenu
	m := maj.Manifeste{Version: 1, Produit: maj.Produit, Serie: serie, Emis: "2026-12-29T00:00:00Z", VersionAgent: vers,
		Plateformes: map[string]maj.Fichier{"linux-amd64": {URL: b.srv.URL + "/" + vers + "/souverain-agent", SHA256: hex.EncodeToString(h[:]), Taille: int64(len(contenu))}},
		Revoquees:   revoquees}
	o, _ := json.Marshal(m)
	return o, essais.Signer(b.t, o, b.cle)
}

func ok(context.Context, string, string) error { return nil }

func (b *banc) appliquer(serie uint64, vers string, contenu []byte, courante string, test maj.AutoTest, revoquees ...string) error {
	o, s := b.manifeste(serie, vers, contenu, revoquees...)
	cv, _ := version.Parse(courante)
	v, err := b.m.Verifier(o, s, b.cles, cv, nil, "linux-amd64")
	if err != nil {
		return err
	}
	return b.m.Appliquer(context.Background(), v, b.client(), test)
}

// CLI-11 : mise à jour signée, puis retour arrière.
func TestMiseAJourEtRetourArriere(t *testing.T) {
	b := nouveau(t)
	if err := b.appliquer(1, "1.1.0", []byte("binaire 1.1.0"), "1.0.0", ok); err != nil {
		t.Fatal(err)
	}
	if err := b.appliquer(2, "1.2.0", []byte("binaire 1.2.0"), "1.1.0", ok); err != nil {
		t.Fatal(err)
	}
	e, _ := b.m.Etat()
	if e.Courante != "1.2.0" || e.Precedente != "1.1.0" || e.SerieMax != 2 {
		t.Fatalf("état : %+v", e)
	}
	v, err := b.m.RetourArriere(nil)
	if err != nil || v != "1.1.0" {
		t.Fatalf("retour arrière : %q %v", v, err)
	}
	e, _ = b.m.Etat()
	if e.Courante != "1.1.0" || e.Precedente != "" || e.SerieMax != 2 {
		t.Errorf("après retour : %+v", e)
	}
	if _, err := os.Stat(b.m.Chemin("1.2.0")); err == nil {
		t.Error("version abandonnée toujours sur le disque")
	}
	// Retour au binaire du paquet, puis plus rien à rétablir.
	if v, err = b.m.RetourArriere(nil); err != nil || v != "" {
		t.Errorf("retour au paquet : %q %v", v, err)
	}
	if _, err = b.m.RetourArriere(nil); !errors.Is(err, maj.ErrRien) {
		t.Errorf("attendu ErrRien : %v", err)
	}
}

// CLI-11 : paquet altéré, ancien, rejoué, révoqué, mal signé : refusés, et l'état ne change pas.
func TestRefusDesPaquets(t *testing.T) {
	b := nouveau(t)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(b.appliquer(5, "1.5.0", []byte("binaire 1.5.0"), "1.0.0", ok))
	avant, _ := b.m.Etat()
	cv, _ := version.Parse("1.5.0")
	verifier := func(o []byte, s string) error {
		_, err := b.m.Verifier(o, s, b.cles, cv, []string{"1.9.0"}, "linux-amd64")
		return err
	}
	// signature d'une autre clé
	o, _ := b.manifeste(6, "1.6.0", []byte("x"))
	if err := verifier(o, essais.Signer(t, o, essais.NouvelleCle(t))); !errors.Is(err, maj.ErrSignature) {
		t.Errorf("clé inconnue : %v", err)
	}
	// manifeste altéré après signature
	o, s := b.manifeste(6, "1.6.0", []byte("x"))
	if err := verifier(append([]byte(nil), append(o[:len(o)-2], ' ', '}')...), s); !errors.Is(err, maj.ErrSignature) {
		t.Errorf("manifeste altéré : %v", err)
	}
	// série rejouée / plus ancienne
	for _, serie := range []uint64{5, 4, 1} {
		o, s = b.manifeste(serie, "1.6.0", []byte("x"))
		if err := verifier(o, s); !errors.Is(err, maj.ErrSerie) {
			t.Errorf("série %d : %v", serie, err)
		}
	}
	// version plus ancienne ou égale (série valide)
	for _, v := range []string{"1.4.9", "1.5.0", "0.9.0"} {
		o, s = b.manifeste(10, v, []byte("x"))
		if err := verifier(o, s); !errors.Is(err, maj.ErrAncienne) {
			t.Errorf("version %s : %v", v, err)
		}
	}
	// version révoquée par la configuration (1.9.0), ou par le manifeste lui-même
	o, s = b.manifeste(10, "1.9.0", []byte("x"))
	if err := verifier(o, s); !errors.Is(err, maj.ErrRevoquee) {
		t.Errorf("révoquée par la configuration : %v", err)
	}
	o, s = b.manifeste(10, "1.7.0", []byte("x"), "1.7.0")
	if err := verifier(o, s); !errors.Is(err, maj.ErrRevoquee) {
		t.Errorf("révoquée par son propre manifeste : %v", err)
	}
	// plateforme absente
	if _, err := b.m.Verifier(o, s, b.cles, cv, nil, "windows-amd64"); err == nil {
		t.Error("plateforme absente acceptée")
	}
	// paquet altéré en transit : l'empreinte du manifeste ne correspond plus
	o, s = b.manifeste(11, "1.8.0", []byte("binaire sain"))
	b.paquet["/1.8.0/souverain-agent"] = []byte("binaire piégé")
	v, err := b.m.Verifier(o, s, b.cles, cv, nil, "linux-amd64")
	must(err)
	if err := b.m.Appliquer(context.Background(), v, b.client(), ok); !errors.Is(err, maj.ErrEmpreinte) {
		t.Errorf("paquet altéré : %v", err)
	}
	if _, err := os.Stat(b.m.Chemin("1.8.0")); err == nil {
		t.Error("un paquet altéré est resté sur le disque")
	}
	apres, _ := b.m.Etat()
	if apres.Courante != avant.Courante || apres.SerieMax != avant.SerieMax || apres.Precedente != avant.Precedente {
		t.Errorf("l'état a changé malgré les refus : %+v → %+v", avant, apres)
	}
}

// CLI-11 : l'auto-test de la nouvelle version échoue : retour arrière automatique, rien n'est activé.
func TestAutoTestEnEchec(t *testing.T) {
	b := nouveau(t)
	if err := b.appliquer(1, "1.1.0", []byte("ok"), "1.0.0", ok); err != nil {
		t.Fatal(err)
	}
	mauvais := func(context.Context, string, string) error { return errors.New("ne démarre pas") }
	if err := b.appliquer(2, "1.2.0", []byte("casse"), "1.1.0", mauvais); !errors.Is(err, maj.ErrAutoTest) {
		t.Fatalf("attendu ErrAutoTest : %v", err)
	}
	e, _ := b.m.Etat()
	if e.Courante != "1.1.0" || e.SerieMax != 1 {
		t.Errorf("la version défaillante a été activée : %+v", e)
	}
	if _, err := os.Stat(b.m.Chemin("1.2.0")); err == nil {
		t.Error("version défaillante restée sur le disque")
	}
}

// CLI-11 : une version posée qui ne confirme jamais son démarrage est abandonnée automatiquement.
func TestRetourArriereAutomatique(t *testing.T) {
	b := nouveau(t)
	_ = b.appliquer(1, "1.1.0", []byte("a"), "1.0.0", ok)
	_ = b.appliquer(2, "1.2.0", []byte("b"), "1.1.0", ok)
	for i := 0; i < maj.TentativesMax; i++ {
		if r, err := b.m.Tenter(nil); r || err != nil {
			t.Fatalf("tentative %d : retour prématuré %v %v", i, r, err)
		}
	}
	r, err := b.m.Tenter(nil)
	if err != nil || !r {
		t.Fatalf("retour arrière automatique attendu : %v %v", r, err)
	}
	if e, _ := b.m.Etat(); e.Courante != "1.1.0" {
		t.Errorf("courante = %q", e.Courante)
	}
	// Une version qui confirme son démarrage n'est jamais abandonnée.
	_ = b.appliquer(3, "1.3.0", []byte("c"), "1.1.0", ok)
	for i := 0; i < 10; i++ {
		if r, _ := b.m.Tenter(nil); r {
			t.Fatal("version confirmée abandonnée")
		}
		_ = b.m.Confirmer()
	}
}

// CLI-11 : Choisir n'exécute ni une version révoquée, ni un binaire modifié sur le disque, ni plus ancienne que le paquet.
func TestChoisir(t *testing.T) {
	b := nouveau(t)
	_ = b.appliquer(1, "1.1.0", []byte("a"), "1.0.0", ok)
	_ = b.appliquer(2, "1.2.0", []byte("b"), "1.1.0", ok)
	p, _ := version.Parse("1.0.0")
	if c := b.m.Choisir(p, nil); c != b.m.Chemin("1.2.0") {
		t.Errorf("choix : %q", c)
	}
	if c := b.m.Choisir(p, []string{"1.2.0"}); c != b.m.Chemin("1.1.0") {
		t.Errorf("1.2.0 révoquée : repli sur 1.1.0 attendu, obtenu %q", c)
	}
	if c := b.m.Choisir(p, []string{"1.2.0", "1.1.0"}); c != "" {
		t.Errorf("tout révoqué : binaire du paquet attendu, obtenu %q", c)
	}
	must := os.WriteFile(b.m.Chemin("1.2.0"), []byte("binaire remplacé"), 0o755)
	if must != nil {
		t.Fatal(must)
	}
	if c := b.m.Choisir(p, nil); c != b.m.Chemin("1.1.0") {
		t.Errorf("binaire modifié sur le disque : repli attendu, obtenu %q", c)
	}
	nouveauPaquet, _ := version.Parse("1.2.0")
	if c := b.m.Choisir(nouveauPaquet, nil); c != "" {
		t.Errorf("paquet plus récent que les versions posées : %q", c)
	}
}

// CLI-11 : retour arrière interdit vers une version révoquée entre-temps.
func TestRetourArriereVersRevoquee(t *testing.T) {
	b := nouveau(t)
	_ = b.appliquer(1, "1.1.0", []byte("a"), "1.0.0", ok)
	_ = b.appliquer(2, "1.2.0", []byte("b"), "1.1.0", ok)
	if _, err := b.m.RetourArriere([]string{"1.1.0"}); !errors.Is(err, maj.ErrRevoquee) {
		t.Errorf("retour vers une version révoquée : %v", err)
	}
}

func TestManifesteInvalide(t *testing.T) {
	for nom, doc := range map[string]string{
		"produit":     `{"version":1,"produit":"autre","serie":1,"emis":"2026-01-01T00:00:00Z","version_agent":"1.0.0","plateformes":{}}`,
		"http":        `{"version":1,"produit":"souverain-agent","serie":1,"emis":"2026-01-01T00:00:00Z","version_agent":"1.0.0","plateformes":{"linux-amd64":{"url":"http://x/y","sha256":"` + hex.EncodeToString(make([]byte, 32)) + `","taille":10}}}`,
		"version":     `{"version":1,"produit":"souverain-agent","serie":1,"emis":"2026-01-01T00:00:00Z","version_agent":"v1","plateformes":{}}`,
		"taille":      `{"version":1,"produit":"souverain-agent","serie":1,"emis":"2026-01-01T00:00:00Z","version_agent":"1.0.0","plateformes":{"linux-amd64":{"url":"https://x/y","sha256":"` + hex.EncodeToString(make([]byte, 32)) + `","taille":999999999}}}`,
		"pas json":    `{`,
		"série nulle": `{"version":1,"produit":"souverain-agent","serie":0,"emis":"2026-01-01T00:00:00Z","version_agent":"1.0.0","plateformes":{}}`,
	} {
		if _, err := maj.LireManifeste([]byte(doc)); err == nil {
			t.Errorf("%s : manifeste accepté", nom)
		}
	}
	_ = filepath.Join
}

// CLI-12 : la clé de mise à jour peut tourner comme celle de configuration (un fichier signé par l'ancienne seule
// n'est plus accepté dès que la liste de confiance est remplacée).
func TestRotationCleMiseAJour(t *testing.T) {
	b := nouveau(t)
	nouvelle := essais.NouvelleCle(t)
	o, s := b.manifeste(1, "1.1.0", []byte("a"))
	cv, _ := version.Parse("1.0.0")
	nc, _ := signature.LireCles(nouvelle.Pub)
	if _, err := b.m.Verifier(o, s, nc, cv, nil, "linux-amd64"); !errors.Is(err, maj.ErrSignature) {
		t.Errorf("ancienne clé acceptée après rotation : %v", err)
	}
	both := append(append([]signature.Cle{}, b.cles...), nc...)
	if _, err := b.m.Verifier(o, essais.Signer(t, o, b.cle, nouvelle), both, cv, nil, "linux-amd64"); err != nil {
		t.Errorf("double signature pendant la rotation : %v", err)
	}
	if _, err := b.m.Verifier(o, essais.Signer(t, o, nouvelle), nc, cv, nil, "linux-amd64"); err != nil {
		t.Errorf("nouvelle clé seule : %v", err)
	}
}
