package administre

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"souverainnet/clients/agent/internal/essais"
	"souverainnet/clients/agent/internal/signature"
)

func ecrire(t *testing.T, dossier string, doc string, cle essais.Cle) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dossier, NomFichier), []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dossier, NomFichier+".sig"), []byte(essais.Signer(t, []byte(doc), cle)), 0o600); err != nil {
		t.Fatal(err)
	}
}

const valide = `{"version":1,"organisation":"Mairie de Test","emis":"2026-12-29T00:00:00Z","consentement_organisation":true}`

func cles(t *testing.T, c essais.Cle) []signature.Cle {
	t.Helper()
	k, err := signature.LireCles(c.Pub)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func TestCLI26_DecisionSigneeParLeMOAAcceptee(t *testing.T) {
	d, moa := t.TempDir(), essais.NouvelleCle(t)
	ecrire(t, d, valide, moa)
	dec, err := Lire(d, cles(t, moa))
	if err != nil || dec.Organisation != "Mairie de Test" {
		t.Fatalf("%v %v", dec, err)
	}
}

func TestCLI19_SansDecisionAppareilOrdinaireJamaisSilencieux(t *testing.T) {
	if _, err := Lire(t.TempDir(), nil); err != ErrAbsente {
		t.Fatalf("%v", err)
	}
}

func TestCLI19_DecisionFabriqueeParUnVisiteurRefusee(t *testing.T) {
	moa, visiteur := essais.NouvelleCle(t), essais.NouvelleCle(t)
	d := t.TempDir()
	ecrire(t, d, valide, visiteur) // signée par une autre clé
	if _, err := Lire(d, cles(t, moa)); err != ErrInvalide {
		t.Fatalf("signature d'une autre clé : %v", err)
	}
	ecrire(t, d, valide, moa)
	if err := os.WriteFile(filepath.Join(d, NomFichier), []byte(strings.Replace(valide, "Mairie", "Pirate", 1)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Lire(d, cles(t, moa)); err != ErrInvalide {
		t.Fatalf("fichier altéré : %v", err)
	}
	_ = os.Remove(filepath.Join(d, NomFichier+".sig"))
	if _, err := Lire(d, cles(t, moa)); err != ErrInvalide {
		t.Fatalf("signature absente : %v", err)
	}
}

func TestCLI19_ConsentementDeLOrganisationDoitEtreExplicite(t *testing.T) {
	moa := essais.NouvelleCle(t)
	for nom, doc := range map[string]string{
		"consentement faux":       strings.Replace(valide, `true`, `false`, 1),
		"consentement absent":     `{"version":1,"organisation":"Mairie de Test","emis":"2026-12-29T00:00:00Z"}`,
		"champ inconnu":           strings.Replace(valide, `"version":1,`, `"version":1,"visiteur":true,`, 1),
		"version inconnue":        strings.Replace(valide, `"version":1`, `"version":2`, 1),
		"organisation vide":       strings.Replace(valide, "Mairie de Test", "", 1),
		"date illisible":          strings.Replace(valide, "2026-12-29T00:00:00Z", "hier", 1),
		"caractères dangereux":    strings.Replace(valide, "Mairie de Test", "A\"; rm -rf /", 1),
		"organisation trop brève": strings.Replace(valide, "Mairie de Test", "A", 1),
	} {
		d := t.TempDir()
		ecrire(t, d, doc, moa)
		if _, err := Lire(d, cles(t, moa)); err != ErrInvalide {
			t.Errorf("%s : devait être refusé, obtenu %v", nom, err)
		}
	}
}

func TestCLI26_JournalLocalSansNomResoluListeFermee(t *testing.T) {
	j := Journal{Chemin: filepath.Join(t.TempDir(), "n3", "journal-local.log"), Heure: func() time.Time { return time.Date(2026, 12, 29, 1, 2, 3, 0, time.UTC) }}
	if err := j.Ajouter("activation", "Mairie de Test", "ok"); err != nil {
		t.Fatal(err)
	}
	if err := j.Ajouter("desinstallation", "Mairie de Test", "ok"); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(j.Chemin)
	l := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(l) != 2 || !strings.Contains(l[0], `"t":"2026-12-29T01:02:03Z"`) || !strings.Contains(l[1], "desinstallation") {
		t.Fatalf("%q", b)
	}
	if err := j.Ajouter("resolution de boutique.bni", "x", "ok"); err == nil {
		t.Fatal("le journal n'accepte aucun nom résolu (CLI-13) : liste fermée d'événements")
	}
	st, _ := os.Stat(j.Chemin)
	if st.Mode().Perm() != 0o640 {
		t.Fatalf("droits %v", st.Mode().Perm())
	}
}
