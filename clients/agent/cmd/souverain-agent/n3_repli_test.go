package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/essais"
)

const decisionOrg = `{"version":1,"organisation":"Mairie de Test","emis":"2026-12-29T00:00:00Z","consentement_organisation":true}`

// poserDecision écrit administre.json (+ signature) comme le fait le paquet N3.
func poserDecision(t *testing.T, p *poste, doc string, cle essais.Cle) {
	t.Helper()
	for f, c := range map[string]string{"administre.json": doc, "administre.json.sig": essais.Signer(t, []byte(doc), cle)} {
		if err := os.WriteFile(filepath.Join(p.c.Conf, f), []byte(c), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func journal(p *poste) string {
	b, _ := os.ReadFile(filepath.Join(p.c.Donnees, "journal-local.log"))
	return string(b)
}

// CLI-19 : une activation sans aucune confirmation visible est refusée sur un appareil ordinaire.
func TestCLI19_ActivationSilencieuseRefuseeSurUnAppareilOrdinaire(t *testing.T) {
	p := nouveauPoste(t, nil)
	avant := arbre(t, p.racine)
	err := cmdActiver(p.arg("-silencieux"))
	if err == nil || !strings.Contains(err.Error(), "CLI-19") {
		t.Fatalf("attendu un refus citant CLI-19, obtenu %v", err)
	}
	// Même combiné à -oui : le silence n'est pas un accord.
	if err := cmdActiver(p.arg("-silencieux", "-oui")); err == nil {
		t.Fatal("-silencieux ne doit jamais s'ouvrir à un appareil non administré")
	}
	if arbre(t, p.racine) != avant || len(p.exec.appels) != 0 || moteur(p.c).Actif() {
		t.Fatal("rien ne devait être modifié")
	}
}

// CLI-19 : l'activation ordinaire exige une réponse visible ; l'absence de réponse n'est pas un accord.
func TestCLI19_SansReponseLActivationNeSefaitPas(t *testing.T) {
	p := nouveauPoste(t, nil)
	avant := arbre(t, p.racine)
	for _, entree := range []string{"", "\n", "peut-être\n", "non\n"} {
		if err := avecEntree(t, entree, func() error { return cmdActiver(p.arg()) }); err == nil {
			t.Fatalf("entrée %q : activation acceptée sans accord", entree)
		}
	}
	if arbre(t, p.racine) != avant || len(p.exec.appels) != 0 {
		t.Fatal("rien ne devait être modifié")
	}
}

// CLI-19 : une décision fabriquée (autre clé, ou fichier altéré) n'ouvre pas l'activation silencieuse.
func TestCLI19_DecisionNonAuthentiqueRefusee(t *testing.T) {
	p := nouveauPoste(t, nil)
	poserDecision(t, p, decisionOrg, essais.NouvelleCle(t)) // signée par un autre que le MOA
	avant := arbre(t, p.racine)
	if err := cmdActiver(p.arg("-silencieux")); err == nil {
		t.Fatal("décision signée par une autre clé acceptée")
	}
	poserDecision(t, p, decisionOrg, p.cle)
	if err := os.WriteFile(filepath.Join(p.c.Conf, "administre.json"), []byte(strings.Replace(decisionOrg, "Mairie", "Pirate", 1)), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := cmdActiver(p.arg("-silencieux")); err == nil {
		t.Fatal("décision altérée acceptée")
	}
	if len(p.exec.appels) != 0 || moteur(p.c).Actif() {
		t.Fatal("rien ne devait être modifié")
	}
	if journal(p) != "" {
		t.Fatalf("aucun journal pour un refus d'une décision douteuse : %q", journal(p))
	}
	_ = avant
}

// CLI-26 : appareil administré : activation sans question seulement avec la décision signée de l'organisation, avec
// journal local ; désinstallation complète (état identique, journal compris).
func TestCLI26_AppareilAdministreActivationJournalEtDesinstallationComplete(t *testing.T) {
	p := nouveauPoste(t, func(p *poste) { p.opts.Racines = []string{essais.Racine(t, p.opts.Extensions, nil)} })
	_ = os.MkdirAll(filepath.Join(p.c.Prefixe, "usr/local/share/ca-certificates"), 0o755)
	_ = os.MkdirAll(filepath.Join(p.c.Prefixe, "etc/ssl/certs"), 0o755)
	_ = os.WriteFile(filepath.Join(p.c.Prefixe, "etc/ssl/certs/ca-certificates.crt"), []byte("lot"), 0o644)
	poserDecision(t, p, decisionOrg, p.cle)
	avant := arbre(t, p.c.Prefixe)
	if err := cmdActiver(p.arg("-silencieux")); err != nil {
		t.Fatal(err)
	}
	if !moteur(p.c).Actif() {
		t.Fatal("l'organisation consentante devait pouvoir activer")
	}
	j := journal(p)
	if !strings.Contains(j, `"evenement":"activation"`) || !strings.Contains(j, "Mairie de Test") || strings.Contains(j, ".bni") {
		t.Fatalf("journal local : %q", j)
	}
	if err := cmdDesinstaller(p.arg("-oui")); err != nil {
		t.Fatal(err)
	}
	if arbre(t, p.c.Prefixe) != avant {
		t.Errorf("état système différent après désinstallation :\n%s\n---\n%s", avant, arbre(t, p.c.Prefixe))
	}
	if _, err := os.Stat(p.c.Donnees); err == nil {
		t.Error("données et journal local conservés : la désinstallation n'est pas complète (CLI-26)")
	}
}

// CLI-26 : sur un appareil administré, l'activation interactive demande toujours : la décision de l'organisation
// n'est employée que par -silencieux ; un refus est journalisé.
func TestCLI26_SansIndicateurSilencieuxLaQuestionEstPosee(t *testing.T) {
	p := nouveauPoste(t, nil)
	poserDecision(t, p, decisionOrg, p.cle)
	if err := avecEntree(t, "n\n", func() error { return cmdActiver(p.arg()) }); err == nil {
		t.Fatal("activation sans accord acceptée")
	}
	if len(p.exec.appels) != 0 || moteur(p.c).Actif() {
		t.Fatal("rien ne devait être modifié")
	}
	if !strings.Contains(journal(p), "activation_refusee") {
		t.Fatalf("le refus doit figurer au journal local : %q", journal(p))
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Commande repli.
// ---------------------------------------------------------------------------------------------------------------

func posteRepli(t *testing.T, g *essais.Passerelle, domaines []config.DomaineRepli, passerelles []string) *poste {
	t.Helper()
	p := nouveauPoste(t, func(p *poste) {
		p.opts.Repli = &config.Repli{Passerelles: passerelles, Domaines: domaines}
		// Un point DNS chiffré sur le port 443 (CLI-28 étape 2) : ici, une adresse locale où rien n'écoute (bloqué).
		p.opts.Points = append(p.opts.Points, config.Point{ID: "p443", URL: "https://127.0.0.1/dns-query", Portee: "mondial"})
	})
	racinesEssai = g.Racines
	return p
}

var (
	dA = config.DomaineRepli{Amorcage: "amorcage-a.net", Contenus: "contenus-a.net", Bureau: "Bureau A"}
	dB = config.DomaineRepli{Amorcage: "amorcage-b.org", Contenus: "contenus-b.org", Bureau: "Bureau B"}
)

func sortieRepli(t *testing.T, p *poste, args ...string) (map[string]any, error) {
	t.Helper()
	ancien := os.Stdout
	r, w, _ := os.Pipe()
	os.Stdout = w
	err := cmdRepli(p.arg(append([]string{"-json"}, args...)...))
	_ = w.Close()
	os.Stdout = ancien
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(r)
	var m map[string]any
	_ = json.Unmarshal(buf.Bytes(), &m)
	return m, err
}

func TestCLI28_CommandeRepliRelaisDeLaPasserelleN0(t *testing.T) {
	g := essais.NouvellePasserelle(t, [2]string{dA.Amorcage, dA.Contenus}, [2]string{dB.Amorcage, dB.Contenus})
	p := posteRepli(t, g, []config.DomaineRepli{dA, dB}, []string{"127.0.0.1:1", g.Adresse})
	m, err := sortieRepli(t, p, "boutique.bni")
	if err != nil || m["etape"] != "relais_passerelle" || m["url"] != "https://acces.amorcage-a.net/ouvrir/boutique.bni" {
		t.Fatalf("%v %v", m, err)
	}
}

func TestCLI28_CommandeRepliSecondDomaineQuandLePremierEstBloque(t *testing.T) {
	g := essais.NouvellePasserelle(t, [2]string{dA.Amorcage, dA.Contenus}, [2]string{dB.Amorcage, dB.Contenus})
	g.Bloquer("acces."+dA.Amorcage, "sonde.c."+dA.Contenus)
	// Le point DNS d'essai est un serveur DoH sur un port autre que 443 : il n'est pas un repli de l'étape 2.
	p := posteRepli(t, g, []config.DomaineRepli{dA, dB}, []string{"127.0.0.1:1", g.Adresse})
	m, err := sortieRepli(t, p, "boutique.bni")
	if err != nil || m["etape"] != "second_domaine" {
		t.Fatalf("%v %v", m, err)
	}
}

func TestCLI06_CommandeRepliRefuseUnNomHorsExtensionSansRienEnvoyer(t *testing.T) {
	g := essais.NouvellePasserelle(t, [2]string{dA.Amorcage, dA.Contenus}, [2]string{dB.Amorcage, dB.Contenus})
	p := posteRepli(t, g, []config.DomaineRepli{dA, dB}, []string{"127.0.0.1:1", g.Adresse})
	for _, nom := range []string{"www.exemple.com", "boutique", "x.bni.exemple.com"} {
		if _, err := sortieRepli(t, p, nom); err == nil {
			t.Errorf("%q devait être refusé", nom)
		}
	}
	if len(g.Vus()) != 0 {
		t.Fatalf("aucune connexion ne devait partir : %v", g.Vus())
	}
}

func TestCLI21_CommandeRepliSansSectionRepliRefuse(t *testing.T) {
	p := nouveauPoste(t, nil)
	if _, err := sortieRepli(t, p, "boutique.bni"); err == nil || !strings.Contains(err.Error(), "repli") {
		t.Fatalf("%v", err)
	}
}

func TestCLI28_CommandeRepliToutBloqueDitLaVerite(t *testing.T) {
	g := essais.NouvellePasserelle(t, [2]string{dA.Amorcage, dA.Contenus}, [2]string{dB.Amorcage, dB.Contenus})
	g.Bloquer("acces."+dA.Amorcage, "sonde.c."+dA.Contenus, "acces."+dB.Amorcage, "sonde.c."+dB.Contenus)
	p := posteRepli(t, g, []config.DomaineRepli{dA, dB}, []string{"127.0.0.1:1", g.Adresse})
	m, err := sortieRepli(t, p, "boutique.bni")
	if err == nil || m["atteint"] != false || !strings.Contains(m["erreur"].(string), "distribution hors ligne") {
		t.Fatalf("%v %v", m, err)
	}
}

func TestCLI03_ImporterRefuseUnFichierNonAuthentique(t *testing.T) {
	p := nouveauPoste(t, nil)
	d := t.TempDir()
	doc := `{"version":1,"serie":2,"domaines":[{"role":"amorcage","domaine":"amorcage-c.info","bureau":"C","etat":"actif"}]}`
	_ = os.WriteFile(filepath.Join(d, "amorcage.json"), []byte(doc), 0o644)
	_ = os.WriteFile(filepath.Join(d, "amorcage.json.sig"), []byte(essais.Signer(t, []byte(doc), essais.NouvelleCle(t))), 0o644)
	if err := cmdImporter(p.arg("-dossier", d)); err == nil {
		t.Fatal("fichier signé par une autre clé importé")
	}
	if _, err := os.Stat(p.c.horsLigne()); err == nil {
		t.Fatal("rien ne doit être copié avant vérification")
	}
	_ = os.WriteFile(filepath.Join(d, "amorcage.json.sig"), []byte(essais.Signer(t, []byte(doc), p.cle)), 0o644)
	if err := cmdImporter(p.arg("-dossier", d)); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(p.c.horsLigne(), "amorcage.json")); err != nil {
		t.Fatal(err)
	}
	if err := cmdImporter(p.arg("-dossier", t.TempDir())); err == nil {
		t.Fatal("un dossier vide n'importe rien")
	}
}
