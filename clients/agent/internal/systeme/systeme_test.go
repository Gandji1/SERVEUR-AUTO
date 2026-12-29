package systeme_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"testing"

	"souverainnet/clients/agent/internal/essais"
	"souverainnet/clients/agent/internal/systeme"
)

// faux exécuteur : enregistre les commandes, peut échouer, peut observer l'état du disque au moment de chaque appel.
type faux struct {
	appels  [][]string
	echec   func(argv []string) (int, error)
	observe func(argv []string)
}

func (f *faux) Lancer(_ context.Context, argv []string) (int, string, error) {
	f.appels = append(f.appels, argv)
	if f.observe != nil {
		f.observe(argv)
	}
	if f.echec != nil {
		if c, err := f.echec(argv); c != 0 || err != nil {
			return c, "", err
		}
	}
	return 0, "", nil
}

// arbre rend l'empreinte du contenu, des modes et des liens d'un dossier : « l'état de l'appareil ».
func arbre(t *testing.T, racine string) string {
	t.Helper()
	var l []string
	_ = filepath.WalkDir(racine, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel(racine, p)
		info, _ := d.Info()
		switch {
		case d.Type()&fs.ModeSymlink != 0:
			c, _ := os.Readlink(p)
			l = append(l, rel+" -> "+c)
		case d.IsDir():
			l = append(l, rel+"/ "+info.Mode().String())
		default:
			b, _ := os.ReadFile(p)
			h := sha256.Sum256(b)
			l = append(l, rel+" "+info.Mode().String()+" "+hex.EncodeToString(h[:8]))
		}
		return nil
	})
	sort.Strings(l)
	return strings.Join(l, "\n")
}

func appareil(t *testing.T) string {
	t.Helper()
	r := t.TempDir()
	for f, c := range map[string]string{
		"etc/resolv.conf": "nameserver 192.168.1.1\n", "etc/hosts": "127.0.0.1 localhost\n",
		"etc/ssl/certs/ca-certificates.crt": "LOT D'ORIGINE\n",
	} {
		_ = os.MkdirAll(filepath.Dir(filepath.Join(r, f)), 0o755)
		if err := os.WriteFile(filepath.Join(r, f), []byte(c), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return r
}

func params(t *testing.T, r string) systeme.Params {
	ext := []string{"bni", "afriq"}
	return systeme.Params{
		Extensions: ext, Adresse: "127.0.53.1", Prefixe: r, Binaire: "/usr/lib/souverain-agent/souverain-agent",
		Racines: []systeme.Racine{{Nom: "r1", PEM: []byte(essais.Racine(t, ext, nil))}},
	}
}

func moteur(t *testing.T, f *faux) (*systeme.Moteur, string) {
	j := filepath.Join(t.TempDir(), "etat", "activation.json")
	return &systeme.Moteur{Exec: f, Journal: j}, j
}

// CLI-16, CLI-10 : après activation puis retrait, l'état de l'appareil est identique à l'état antérieur, certificat
// compris ; les dossiers créés sont retirés.
func TestEtatAvantApresIdentique(t *testing.T) {
	r := appareil(t)
	avant := arbre(t, r)
	pl, err := systeme.ParPlateforme("linux", params(t, r))
	if err != nil {
		t.Fatal(err)
	}
	m, _ := moteur(t, &faux{})
	if _, err := m.Appliquer(context.Background(), pl); err != nil {
		t.Fatal(err)
	}
	pendant := arbre(t, r)
	if pendant == avant || !strings.Contains(pendant, "usr/local/share/ca-certificates/souverainnet-r1.crt") {
		t.Fatal("l'activation n'a pas posé le certificat")
	}
	if !m.Actif() {
		t.Fatal("journal absent après activation")
	}
	if _, err := m.Retirer(context.Background()); err != nil {
		t.Fatal(err)
	}
	if apres := arbre(t, r); apres != avant {
		t.Fatalf("état différent après retrait :\n--- avant\n%s\n--- après\n%s", avant, apres)
	}
	if m.Actif() {
		t.Error("journal restant après retrait")
	}
	if _, err := m.Retirer(context.Background()); !errors.Is(err, systeme.ErrInactif) {
		t.Errorf("second retrait : %v", err)
	}
}

// CLI-16 : le magasin de certificats n'est régénéré qu'APRÈS la suppression du certificat (sinon le lien du
// magasin survit au retrait : défaut constaté dans un conteneur réel).
func TestMagasinRegenereApresSuppressionDuCertificat(t *testing.T) {
	r := appareil(t)
	pl, _ := systeme.ParPlateforme("linux", params(t, r))
	m, _ := moteur(t, &faux{})
	if _, err := m.Appliquer(context.Background(), pl); err != nil {
		t.Fatal(err)
	}
	certificat := filepath.Join(r, "usr/local/share/ca-certificates/souverainnet-r1.crt")
	presentALaRegeneration := true
	f := &faux{observe: func(argv []string) {
		if argv[0] == "update-ca-certificates" {
			_, err := os.Stat(certificat)
			presentALaRegeneration = err == nil
		}
	}}
	m.Exec = f
	if _, err := m.Retirer(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(f.appels, func(a []string) bool { return a[0] == "update-ca-certificates" && slices.Contains(a, "--fresh") }) {
		t.Fatal("magasin non régénéré au retrait")
	}
	if presentALaRegeneration {
		t.Error("le magasin est régénéré AVANT la suppression du certificat")
	}
}

// CLI-16 : un fichier déjà présent au même chemin est restauré tel quel (pas seulement supprimé).
func TestFichierPreexistantRestaure(t *testing.T) {
	r := appareil(t)
	chemin := filepath.Join(r, "usr/local/share/ca-certificates/souverainnet-r1.crt")
	_ = os.MkdirAll(filepath.Dir(chemin), 0o755)
	_ = os.WriteFile(chemin, []byte("CERTIFICAT DE L'ADMINISTRATEUR\n"), 0o600)
	avant := arbre(t, r)
	pl, _ := systeme.ParPlateforme("linux", params(t, r))
	m, _ := moteur(t, &faux{})
	if _, err := m.Appliquer(context.Background(), pl); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Retirer(context.Background()); err != nil {
		t.Fatal(err)
	}
	if apres := arbre(t, r); apres != avant {
		t.Fatalf("fichier d'origine non restauré :\n%s\n---\n%s", avant, apres)
	}
}

// CLI-16 : la sauvegarde est écrite AVANT la première modification (journal présent à la première commande, certificat
// encore absent du disque à ce moment-là pour la capture).
func TestSauvegardeAvantModification(t *testing.T) {
	r := appareil(t)
	pl, _ := systeme.ParPlateforme("linux", params(t, r))
	var f *faux
	m, j := moteur(t, nil)
	vu := false
	f = &faux{observe: func(argv []string) {
		if !vu {
			vu = true
			if _, err := os.Stat(j); err != nil {
				t.Errorf("journal absent à la première commande : %v", err)
			}
		}
	}}
	m.Exec = f
	if _, err := m.Appliquer(context.Background(), pl); err != nil {
		t.Fatal(err)
	}
	if !vu {
		t.Fatal("aucune commande exécutée")
	}
	// Un journal impossible à écrire interdit toute modification.
	m2 := &systeme.Moteur{Exec: &faux{}, Journal: "/proc/nexiste/pas/journal.json"}
	r2 := appareil(t)
	avant := arbre(t, r2)
	pl2, _ := systeme.ParPlateforme("linux", params(t, r2))
	if _, err := m2.Appliquer(context.Background(), pl2); err == nil {
		t.Fatal("activation sans sauvegarde possible acceptée")
	}
	if arbre(t, r2) != avant {
		t.Error("modification faite alors que la sauvegarde a échoué")
	}
}

// CLI-16, INV-07 : une commande qui échoue en cours d'activation défait tout ; une seconde activation est idempotente.
func TestEchecMilieuEtIdempotence(t *testing.T) {
	r := appareil(t)
	avant := arbre(t, r)
	pl, _ := systeme.ParPlateforme("linux", params(t, r))
	panne := &faux{echec: func(a []string) (int, error) {
		if a[0] == "systemctl" {
			return 1, nil
		}
		return 0, nil
	}}
	// systemctl est optionnelle : l'échec est consigné sans défaire.
	m, _ := moteur(t, panne)
	notes, err := m.Appliquer(context.Background(), pl)
	if err != nil || len(notes) == 0 {
		t.Fatalf("commande optionnelle en échec : %v %v", err, notes)
	}
	// Seconde application : même résultat, une seule entrée de chaque annulation.
	if _, err := m.Appliquer(context.Background(), pl); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Retirer(context.Background()); err != nil {
		t.Fatal(err)
	}
	if arbre(t, r) != avant {
		t.Error("état non rétabli après double activation")
	}
	// Commande obligatoire en échec : tout est défait.
	pl.Ops = append(pl.Ops, systeme.Op{Desc: "obligatoire", Argv: []string{"faux-obligatoire"}, Annulation: []string{"faux-annulation"}})
	m, _ = moteur(t, &faux{echec: func(a []string) (int, error) {
		if a[0] == "faux-obligatoire" {
			return 3, nil
		}
		return 0, nil
	}})
	if _, err := m.Appliquer(context.Background(), pl); err == nil {
		t.Fatal("échec d'une commande obligatoire non signalé")
	}
	if arbre(t, r) != avant || m.Actif() {
		t.Error("l'activation en échec n'a pas été défaite")
	}
}

// INV-02 : si un fichier de résolution surveillé change pendant l'activation, tout est défait.
func TestFichierSurveilleModifie(t *testing.T) {
	r := appareil(t)
	avant := arbre(t, r)
	pl, _ := systeme.ParPlateforme("linux", params(t, r))
	m, _ := moteur(t, &faux{observe: func(argv []string) {
		if argv[0] == "update-ca-certificates" {
			_ = os.WriteFile(filepath.Join(r, "etc/resolv.conf"), []byte("nameserver 127.0.53.1\n"), 0o644)
		}
	}})
	if _, err := m.Appliquer(context.Background(), pl); err == nil || !strings.Contains(err.Error(), "INV-02") {
		t.Fatalf("modification de resolv.conf non détectée : %v", err)
	}
	// resolv.conf a été modifié par l'essai lui-même ; le retour arrière ne le touche pas (il n'est pas à lui).
	_ = os.WriteFile(filepath.Join(r, "etc/resolv.conf"), []byte("nameserver 192.168.1.1\n"), 0o644)
	if arbre(t, r) != avant {
		t.Error("le retour arrière a laissé des traces")
	}
}

// INV-03 : un certificat d'abord présent n'est pas retiré par l'annulation (DejaFait).
func TestDejaFaitNEstPasDefait(t *testing.T) {
	r := appareil(t)
	m, _ := moteur(t, &faux{echec: func(a []string) (int, error) { return 0, nil }})
	pl, _ := systeme.ParPlateforme("windows", params(t, r))
	if _, err := m.Appliquer(context.Background(), pl); err != nil {
		t.Fatal(err)
	}
	fx := m.Exec.(*faux)
	if _, err := m.Retirer(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, a := range fx.appels {
		if a[0] == "certutil" && slices.Contains(a, "-delstore") {
			t.Error("le certificat déjà présent a été retiré")
		}
	}
}

// INV-02, CLI-09, CLI-10 : contenu des plans. Seules les extensions sont routées ; marque de l'agent ; aucun VPN ni
// règle par défaut.
func TestContenuDesPlans(t *testing.T) {
	r := appareil(t)
	p := params(t, r)
	for _, goos := range []string{"linux", "darwin", "windows"} {
		pl, err := systeme.ParPlateforme(goos, p)
		if err != nil {
			t.Fatal(err)
		}
		var texte string
		for _, op := range pl.Ops {
			texte += op.Fichier + " " + string(op.Contenu) + " " + strings.Join(op.Argv, " ") + "\n"
		}
		for _, interdit := range []string{"0.0.0.0", "default-route yes", "Set-DnsClientServerAddress", "Add-VpnConnection", "rasdial", "route add", "networksetup", "/etc/resolv.conf", "/etc/hosts", "scutil"} {
			if strings.Contains(texte, interdit) && !(interdit == "/etc/resolv.conf" && goos == "linux") {
				t.Errorf("%s : le plan contient %q", goos, interdit)
			}
		}
		for _, op := range pl.Ops {
			if op.Fichier == "/etc/resolv.conf" || op.Fichier == "/etc/hosts" {
				t.Errorf("%s : le plan écrit un fichier de résolution global", goos)
			}
		}
	}
	w, _ := systeme.ParPlateforme("windows", p)
	script := w.Ops[0].Argv[len(w.Ops[0].Argv)-1]
	if strings.Count(script, "Add-DnsClientNrptRule") != 2 || !strings.Contains(script, "-Namespace '.bni'") || !strings.Contains(script, "-Namespace '.afriq'") ||
		!strings.Contains(script, "-Comment 'SouverainNet'") {
		t.Errorf("règles NRPT : %s", script)
	}
	if !strings.Contains(strings.Join(w.Ops[0].Annulation, " "), "$_.Comment -eq 'SouverainNet'") {
		t.Error("le retrait NRPT doit viser les seules règles de l'agent")
	}
	d, _ := systeme.ParPlateforme("darwin", p)
	var fichiers []string
	for _, op := range d.Ops {
		if strings.HasPrefix(op.Fichier, r+"/etc/resolver/") {
			fichiers = append(fichiers, strings.TrimPrefix(op.Fichier, r+"/etc/resolver/"))
		}
	}
	sort.Strings(fichiers)
	if !slices.Equal(fichiers, []string{"afriq", "bni"}) {
		t.Errorf("fichiers /etc/resolver : %v", fichiers)
	}
	app, ret := systeme.RoutageLinux(p.Extensions, p.Adresse)
	flat := ""
	for _, a := range app {
		flat += strings.Join(a, " ") + "\n"
	}
	if !strings.Contains(flat, "resolvectl domain souverain0 ~bni ~afriq") || !strings.Contains(flat, "resolvectl default-route souverain0 no") ||
		!strings.Contains(flat, "resolvectl dns souverain0 127.0.53.1") || len(ret) != 2 {
		t.Errorf("routage Linux : %s", flat)
	}
}

func TestPlateformeEtNomsInvalides(t *testing.T) {
	r := appareil(t)
	if _, err := systeme.ParPlateforme("plan9", params(t, r)); err == nil {
		t.Error("plateforme inconnue acceptée")
	}
	p := params(t, r)
	p.Racines[0].Nom = "../evil"
	if _, err := systeme.ParPlateforme("linux", p); err == nil {
		t.Error("nom de racine avec séparateur accepté")
	}
}
