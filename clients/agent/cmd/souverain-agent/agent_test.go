package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/dnsd"
	"souverainnet/clients/agent/internal/essais"
	"souverainnet/clients/agent/internal/maj"
	"souverainnet/clients/agent/internal/systeme"
	"souverainnet/clients/agent/internal/version"
)

func versionAgent() version.V { return version.MustCourante() }

type fauxExec struct{ appels [][]string }

func (f *fauxExec) Lancer(_ context.Context, a []string) (int, string, error) {
	f.appels = append(f.appels, a)
	return 0, "", nil
}

// poste fabrique un appareil d'essai : paquet installé (conf), données, préfixe système, et les clés d'essai.
type poste struct {
	t       *testing.T
	racine  string
	c       *chemins
	cle     essais.Cle
	opts    essais.Options
	doh     *essais.ServeurDoH
	exec    *fauxExec
	amorces map[string]any
}

func nouveauPoste(t *testing.T, extra func(*poste)) *poste {
	t.Helper()
	racine, err := os.MkdirTemp("", "agent-essai-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(racine) })
	_ = os.Chmod(racine, 0o755)
	p := &poste{t: t, racine: racine, cle: essais.NouvelleCle(t), exec: &fauxExec{}}
	p.c = &chemins{
		Conf: filepath.Join(racine, "conf"), Donnees: filepath.Join(racine, "donnees"), Journal: filepath.Join(racine, "journal", "activation.json"),
		Binaire: filepath.Join(racine, "bin", "souverain-agent"), Prefixe: filepath.Join(racine, "systeme"),
	}
	for _, d := range []string{p.c.Conf, p.c.Donnees, p.c.Prefixe + "/etc"} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(p.c.Prefixe+"/etc/resolv.conf", []byte("nameserver 192.168.1.1\n"), 0o644)
	_ = os.WriteFile(p.c.Prefixe+"/etc/hosts", []byte("127.0.0.1 localhost\n"), 0o644)
	p.doh = essais.NouveauServeurDoH(t)
	p.opts = essais.Options{
		Serie: 1, Extensions: []string{"bni", "afriq"}, ClesConfig: []essais.Cle{p.cle}, ClesMAJ: []essais.Cle{p.cle},
		Points: []config.Point{{ID: "p1", URL: p.doh.URL + "/dns-query", Portee: "mondial"}},
	}
	p.amorces = map[string]any{"url_configuration": "https://127.0.0.1:1/configuration.json", "mise_a_jour_automatique": false}
	if extra != nil {
		extra(p)
	}
	p.ecrireConf()
	executeur = p.exec
	t.Cleanup(func() { executeur = systeme.Systeme{}; racinesEssai = nil })
	return p
}

func (p *poste) ecrireConf() {
	p.t.Helper()
	b := essais.Config(p.t, p.opts)
	am, _ := json.Marshal(p.amorces)
	for f, c := range map[string][]byte{
		"amorcage.json": am, "cles-configuration.pem": p.cle.Pub,
		"configuration-initiale.json": b, "configuration-initiale.json.sig": []byte(essais.Signer(p.t, b, p.cle)),
	} {
		if err := os.WriteFile(filepath.Join(p.c.Conf, f), c, 0o644); err != nil {
			p.t.Fatal(err)
		}
	}
}

func (p *poste) arg(extra ...string) []string {
	return append([]string{"-conf", p.c.Conf, "-donnees", p.c.Donnees, "-journal", p.c.Journal, "-binaire", p.c.Binaire, "-prefixe", p.c.Prefixe}, extra...)
}

func arbre(t *testing.T, racine string) string {
	t.Helper()
	var l []string
	_ = filepath.WalkDir(racine, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel(racine, p)
		if d.IsDir() {
			l = append(l, rel+"/")
			return nil
		}
		b, _ := os.ReadFile(p)
		h := sha256.Sum256(b)
		l = append(l, rel+" "+hex.EncodeToString(h[:6]))
		return nil
	})
	sort.Strings(l)
	return strings.Join(l, "\n")
}

func avecEntree(t *testing.T, contenu string, f func() error) error {
	t.Helper()
	ancien := os.Stdin
	r, w, _ := os.Pipe()
	_, _ = w.WriteString(contenu)
	_ = w.Close()
	os.Stdin = r
	defer func() { os.Stdin = ancien; _ = r.Close() }()
	return f()
}

// INV-03 : sans accord explicite, l'activation ne modifie rien ; avec accord, l'état antérieur est rétabli en deux
// actions (CLI-10) ; la réponse « non » à la confirmation ne désactive pas.
func TestActivationConsentementEtDesactivationEnDeuxActions(t *testing.T) {
	p := nouveauPoste(t, nil)
	avant := arbre(t, p.racine)
	if err := avecEntree(t, "", func() error { return cmdActiver(p.arg()) }); err == nil {
		t.Fatal("activation sans accord acceptée")
	}
	if err := avecEntree(t, "n\n", func() error { return cmdActiver(p.arg()) }); err == nil {
		t.Fatal("activation refusée par la personne, mais acceptée")
	}
	if arbre(t, p.racine) != avant || len(p.exec.appels) != 0 {
		t.Fatal("rien ne devait être modifié sans accord")
	}
	if err := avecEntree(t, "o\n", func() error { return cmdActiver(p.arg()) }); err != nil {
		t.Fatal(err)
	}
	if !moteur(p.c).Actif() {
		t.Fatal("pas actif après accord")
	}
	// Action 1 : la commande ; action 2 : la confirmation. Réponse « non » : toujours actif.
	if err := avecEntree(t, "\n", func() error { return cmdDesactiver(p.arg()) }); err == nil || !moteur(p.c).Actif() {
		t.Fatal("désactivation sans confirmation acceptée")
	}
	if err := avecEntree(t, "o\n", func() error { return cmdDesactiver(p.arg()) }); err != nil {
		t.Fatal(err)
	}
	if moteur(p.c).Actif() {
		t.Error("toujours actif après désactivation")
	}
	if apres := arbre(t, p.racine); apres != avant {
		t.Fatalf("état différent après désactivation :\n%s\n---\n%s", avant, apres)
	}
}

// CLI-16, CLI-10 : désinstallation = retrait de l'activation + effacement des données de l'agent ; état identique à
// celui d'avant l'installation du paquet (hors fichiers du paquet lui-même).
func TestDesinstallation(t *testing.T) {
	p := nouveauPoste(t, func(p *poste) {
		p.opts.Racines = []string{essais.Racine(t, p.opts.Extensions, nil)}
	})
	_ = os.MkdirAll(filepath.Join(p.c.Prefixe, "usr/local/share/ca-certificates"), 0o755)
	_ = os.MkdirAll(filepath.Join(p.c.Prefixe, "etc/ssl/certs"), 0o755)
	_ = os.WriteFile(filepath.Join(p.c.Prefixe, "etc/ssl/certs/ca-certificates.crt"), []byte("lot"), 0o644)
	avant := arbre(t, p.c.Prefixe)
	if err := cmdActiver(p.arg("-oui")); err != nil {
		t.Fatal(err)
	}
	if arbre(t, p.c.Prefixe) == avant || !strings.Contains(arbre(t, p.c.Prefixe), "souverainnet-r") {
		t.Fatal("le certificat n'a pas été posé")
	}
	_ = os.WriteFile(filepath.Join(p.c.Donnees, "configuration.json"), []byte("{}"), 0o644)
	if err := cmdDesinstaller(p.arg("-oui")); err != nil {
		t.Fatal(err)
	}
	if arbre(t, p.c.Prefixe) != avant {
		t.Errorf("état système différent après désinstallation :\n%s\n---\n%s", avant, arbre(t, p.c.Prefixe))
	}
	if _, err := os.Stat(p.c.Donnees); err == nil {
		t.Error("données de l'agent conservées")
	}
	if _, err := os.Stat(filepath.Dir(p.c.Journal)); err == nil {
		t.Error("dossier du journal conservé")
	}
}

// CLI-14 : jamais en administrateur.
func TestRefusAdministrateur(t *testing.T) {
	if refuserAdministrateur(0) == nil && runtime.GOOS != "windows" {
		t.Error("euid 0 accepté")
	}
	if err := refuserAdministrateur(1000); err != nil {
		t.Error(err)
	}
	if err := refuserAdministrateur(-1); err != nil {
		t.Error(err)
	}
}

var (
	constructions sync.Map
	verrou        sync.Mutex
)

// binaire construit l'agent avec la version v (cache par version). Les essais emploient le vrai exécutable.
func binaire(t *testing.T, v string) string {
	t.Helper()
	verrou.Lock()
	defer verrou.Unlock()
	if c, ok := constructions.Load(v); ok {
		return c.(string)
	}
	d, err := os.MkdirTemp("", "agent-bin-")
	if err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(d, 0o755)
	chemin := filepath.Join(d, "souverain-agent")
	cmd := exec.Command("go", "build", "-trimpath", "-ldflags", "-s -w -X souverainnet/clients/agent/internal/version.Courante="+v, "-o", chemin, ".")
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0", "GOTOOLCHAIN=local")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("construction : %v\n%s", err, out)
	}
	constructions.Store(v, chemin)
	return chemin
}

func portLibre(t *testing.T) string {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Close() }()
	return strconv.Itoa(l.Addr().(*net.TCPAddr).Port)
}

func interrogerUDP(t *testing.T, adresse, nom string) []byte {
	t.Helper()
	c, err := net.Dial("udp", adresse)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.Write(essais.Requete(nom, 1, 0)); err != nil {
		t.Fatal(err)
	}
	b := make([]byte, 1500)
	n, err := c.Read(b)
	if err != nil {
		t.Fatalf("%s : %v", nom, err)
	}
	return b[:n]
}

type tampon struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (t *tampon) Write(p []byte) (int, error) { t.mu.Lock(); defer t.mu.Unlock(); return t.b.Write(p) }
func (t *tampon) String() string              { t.mu.Lock(); defer t.mu.Unlock(); return t.b.String() }

func ecrirePEMConfiance(t *testing.T, s *essais.ServeurDoH, chemin string) {
	c := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: s.Certificate().Raw})
	if err := os.WriteFile(chemin, c, 0o644); err != nil {
		t.Fatal(err)
	}
}

// rssKo rend la mémoire résidente (Ko) d'un processus Linux, ou -1 ailleurs.
func rssKo(pid int) int {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	if err != nil {
		return -1
	}
	for _, l := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(l, "VmRSS:") {
			n, _ := strconv.Atoi(strings.Fields(l)[1])
			return n
		}
	}
	return -1
}

func lancerAgent(t *testing.T, p *poste, ecoute string, env ...string) (*exec.Cmd, *tampon) {
	t.Helper()
	bin := binaire(t, "1.0.0")
	cmd := exec.Command(bin, "run", "-conf", p.c.Conf, "-donnees", p.c.Donnees, "-ecoute", ecoute)
	cmd.Env = append([]string{"PATH=/usr/bin:/bin"}, env...)
	journal := &tampon{}
	cmd.Stdout, cmd.Stderr = journal, journal
	if os.Geteuid() == 0 { // CLI-14 : l'essai lance l'agent comme un utilisateur sans privilège
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 65534, Gid: 65534}}
		_ = os.Chmod(filepath.Dir(bin), 0o755)
		_ = os.Chmod(p.c.Donnees, 0o777)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	for i := 0; i < 100; i++ {
		c, err := net.Dial("tcp", ecoute)
		if err == nil {
			_ = c.Close()
			return cmd, journal
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("l'agent ne démarre pas : %s", journal.String())
	return nil, nil
}

// CLI-06, CLI-07, CLI-13, CLI-08, CLI-14, INV-02 : le vrai exécutable, sans privilège, devant un point de résolution
// d'essai. Seules les extensions arrivent au point ; rien n'est journalisé ; la mémoire reste sous 30 Mo.
func TestAgentReel(t *testing.T) {
	p := nouveauPoste(t, nil)
	cert := filepath.Join(p.racine, "ca.pem")
	ecrirePEMConfiance(t, p.doh, cert)
	ecoute := "127.0.0.1:" + portLibre(t)
	cmd, journal := lancerAgent(t, p, ecoute, "SSL_CERT_FILE="+cert)

	for _, nom := range []string{"boutique.bni", "a.b.afriq"} {
		if r := interrogerUDP(t, ecoute, nom); r[3]&0x0F != dnsd.RcodeOK || r[7] != 1 {
			t.Errorf("%s : %v", nom, r[:12])
		}
	}
	horsExtension := []string{"www.google.com", "web.whatsapp.com", "www.facebook.com", "www.youtube.com", "www.mabanque.example", "bni.com"}
	for _, nom := range horsExtension {
		if r := interrogerUDP(t, ecoute, nom); r[3]&0x0F != dnsd.RcodeRefused {
			t.Errorf("%s devait être REFUSED", nom)
		}
	}
	reçus := map[string]bool{}
	for len(p.doh.Noms) > 0 {
		reçus[<-p.doh.Noms] = true
	}
	if len(reçus) != 2 || !reçus["boutique.bni"] || !reçus["a.b.afriq"] {
		t.Errorf("INV-02 : le point de résolution a reçu %v", reçus)
	}
	// CLI-13 : aucun nom dans les journaux de l'agent.
	time.Sleep(100 * time.Millisecond)
	for _, nom := range append(horsExtension, "boutique.bni", "a.b.afriq") {
		if strings.Contains(journal.String(), nom) {
			t.Errorf("CLI-13 : le nom %s figure dans le journal", nom)
		}
	}
	if kb := rssKo(cmd.Process.Pid); kb > 30*1024 {
		t.Errorf("CLI-08 : mémoire résidente %d Ko > 30 Mo", kb)
	} else {
		t.Logf("CLI-08 : mémoire résidente mesurée : %d Ko", kb)
	}
	// Les fichiers écrits par l'agent ne contiennent aucun nom résolu.
	_ = filepath.WalkDir(p.c.Donnees, func(f string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			b, _ := os.ReadFile(f)
			for _, nom := range horsExtension {
				if bytes.Contains(b, []byte(nom)) {
					t.Errorf("CLI-13 : %s contient %s", f, nom)
				}
			}
		}
		return nil
	})
}

// CLI-14 : l'exécutable lancé en administrateur refuse de démarrer.
func TestAgentRefuseRoot(t *testing.T) {
	if os.Geteuid() != 0 {
		return // la vérification en-processus est couverte par TestRefusAdministrateur
	}
	p := nouveauPoste(t, nil)
	cmd := exec.Command(binaire(t, "1.0.0"), "run", "-conf", p.c.Conf, "-donnees", p.c.Donnees, "-ecoute", "127.0.0.1:"+portLibre(t))
	out, err := cmd.CombinedOutput()
	if err == nil || !strings.Contains(string(out), "administrateur") {
		t.Errorf("l'agent a démarré en administrateur : %v %s", err, out)
	}
}

// CLI-12, INV-02, E-13 : la configuration signée est récupérée sur le réseau, mise en cache, et SIGHUP la recharge ;
// l'extension retirée n'est plus résolue ; une configuration plus ancienne est refusée.
func TestActualisationEtRechargement(t *testing.T) {
	p := nouveauPoste(t, nil)
	var courant struct {
		sync.Mutex
		octets []byte
		sig    string
	}
	publier := func(o essais.Options) {
		b := essais.Config(t, o)
		courant.Lock()
		courant.octets, courant.sig = b, essais.Signer(t, b, p.cle)
		courant.Unlock()
	}
	var requetes []string
	var entetes []http.Header
	var mu sync.Mutex
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		requetes = append(requetes, r.Method+" "+r.URL.String())
		entetes = append(entetes, r.Header.Clone())
		mu.Unlock()
		courant.Lock()
		defer courant.Unlock()
		switch r.URL.Path {
		case "/configuration.json":
			_, _ = w.Write(courant.octets)
		case "/configuration.json.sig":
			_, _ = io.WriteString(w, courant.sig)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())
	pool.AddCert(p.doh.Certificate())
	racinesEssai = pool
	p.amorces["url_configuration"] = srv.URL + "/configuration.json"
	p.ecrireConf()
	cert := filepath.Join(p.racine, "ca.pem")
	var pemTous []byte
	for _, c := range []*x509.Certificate{p.doh.Certificate(), srv.Certificate()} {
		pemTous = append(pemTous, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.Raw})...)
	}
	_ = os.WriteFile(cert, pemTous, 0o644)

	ecoute := "127.0.0.1:" + portLibre(t)
	cmd, _ := lancerAgent(t, p, ecoute, "SSL_CERT_FILE="+cert)
	if r := interrogerUDP(t, ecoute, "x.afriq"); r[3]&0x0F != dnsd.RcodeOK {
		t.Fatal("afriq devait être résolue")
	}
	// Nouvelle configuration : afriq retirée, zeta ajoutée.
	o := p.opts
	o.Serie, o.Extensions = 2, []string{"bni", "zeta"}
	publier(o)
	_ = os.Chmod(p.c.Donnees, 0o777)
	if err := cmdActualiser(p.arg()); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(filepath.Join(p.c.Donnees, "configuration.json"), 0o666)
	_ = cmd.Process.Signal(syscall.SIGHUP)
	attendu := func(nom string, rc int) {
		t.Helper()
		var dernier int
		for i := 0; i < 60; i++ {
			dernier = int(interrogerUDP(t, ecoute, nom)[3] & 0x0F)
			if dernier == rc {
				return
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Errorf("%s : rcode %d, %d attendu", nom, dernier, rc)
	}
	attendu("x.zeta", dnsd.RcodeOK)
	attendu("x.afriq", dnsd.RcodeRefused) // E-13 : extension retirée, plus résolue
	// Configuration plus ancienne : refusée, le cache reste.
	o.Serie, o.Extensions = 1, []string{"bni", "afriq", "ancienne"}
	publier(o)
	if err := cmdActualiser(p.arg()); err == nil || !strings.Contains(err.Error(), "série non croissante") {
		t.Errorf("configuration plus ancienne : %v", err)
	}
	// CLI-13 : les requêtes de configuration ne portent ni témoin, ni identifiant, ni requête dans l'URL.
	mu.Lock()
	defer mu.Unlock()
	for i, h := range entetes {
		if strings.Contains(requetes[i], "?") {
			t.Errorf("requête avec paramètres : %s", requetes[i])
		}
		for k := range h {
			if k != "User-Agent" && k != "Accept-Encoding" {
				t.Errorf("en-tête superflu envoyé par l'agent : %s", k)
			}
		}
		if h.Get("User-Agent") != "souverain-agent" {
			t.Errorf("User-Agent : %q", h.Get("User-Agent"))
		}
	}
}

// CLI-11 : mise à jour de bout en bout avec de vrais exécutables : vérification, empreinte, auto-test du nouvel
// exécutable, activation, retour arrière ; refus d'une version révoquée.
func TestMiseAJourBoutEnBout(t *testing.T) {
	v110, v120 := binaire(t, "1.1.0"), binaire(t, "1.2.0")
	p := nouveauPoste(t, nil)
	serveur := map[string][]byte{}
	var mu sync.Mutex
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if b, ok := serveur[r.URL.Path]; ok {
			_, _ = w.Write(b)
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())
	racinesEssai = pool
	p.amorces["url_mise_a_jour"] = srv.URL + "/manifeste.json"
	p.ecrireConf()

	publier := func(serie uint64, v, chemin string, revoquees ...string) {
		bin, _ := os.ReadFile(chemin)
		h := sha256.Sum256(bin)
		m := maj.Manifeste{Version: 1, Produit: maj.Produit, Serie: serie, Emis: "2026-12-29T00:00:00Z", VersionAgent: v,
			Plateformes: map[string]maj.Fichier{plateforme(): {URL: srv.URL + "/bin/" + v, SHA256: hex.EncodeToString(h[:]), Taille: int64(len(bin))}}, Revoquees: revoquees}
		o, _ := json.Marshal(m)
		mu.Lock()
		serveur["/manifeste.json"], serveur["/manifeste.json.sig"], serveur["/bin/"+v] = o, []byte(essais.Signer(t, o, p.cle)), bin
		mu.Unlock()
	}
	d, err := nouveauDemon(p.c)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	// 1. Version plus ancienne ou égale que 1.0.0 : refusée.
	publier(1, "1.0.0", v110)
	if _, _, err := d.mettreAJour(ctx, true); err == nil || !strings.Contains(err.Error(), "non supérieure") {
		t.Errorf("version non supérieure : %v", err)
	}
	// 2. Mise à jour signée valide : vérifiée, auto-test du nouvel exécutable, activée.
	publier(2, "1.1.0", v110)
	chemin, _, err := d.mettreAJour(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(chemin, "version").Output()
	if err != nil || strings.TrimSpace(string(out)) != "1.1.0" {
		t.Fatalf("exécutable posé : %q %v", out, err)
	}
	if d.maj.Choisir(versionAgent(), nil) != chemin {
		t.Error("l'agent ne choisirait pas la version posée")
	}
	// 3. Rejeu du même manifeste : refusé (série).
	if _, _, err := d.mettreAJour(ctx, true); err == nil || !strings.Contains(err.Error(), "série non croissante") {
		t.Errorf("rejeu : %v", err)
	}
	// 4. Paquet altéré en transit (manifeste signé pour un autre contenu) : refusé, état inchangé.
	publier(3, "1.2.0", v120)
	mu.Lock()
	serveur["/bin/1.2.0"] = append([]byte("piege"), serveur["/bin/1.2.0"]...)
	mu.Unlock()
	if _, _, err := d.mettreAJour(ctx, true); err == nil || !strings.Contains(err.Error(), "altéré") {
		t.Errorf("paquet altéré : %v", err)
	}
	if e, _ := d.maj.Etat(); e.Courante != "1.1.0" {
		t.Errorf("état modifié par un paquet altéré : %+v", e)
	}
	// 5. Version révoquée par la configuration signée (série 4 du manifeste) : refusée.
	d.cfg.Revocations.Versions = []string{"1.2.0"}
	publier(4, "1.2.0", v120)
	if _, _, err := d.mettreAJour(ctx, true); err == nil || !strings.Contains(err.Error(), "révoquée") {
		t.Errorf("version révoquée : %v", err)
	}
	d.cfg.Revocations.Versions = nil
	// 6. Mise à jour valide, puis retour arrière par la commande.
	publier(5, "1.2.0", v120)
	if _, _, err := d.mettreAJour(ctx, true); err != nil {
		t.Fatal(err)
	}
	if e, _ := d.maj.Etat(); e.Courante != "1.2.0" || e.Precedente != "1.1.0" {
		t.Fatalf("état : %+v", e)
	}
	if err := cmdRetourArriere(p.arg("-oui")); err != nil {
		t.Fatal(err)
	}
	if e, _ := d.maj.Etat(); e.Courante != "1.1.0" {
		t.Errorf("après retour arrière : %+v", e)
	}
	// 7. Un auto-test en échec (exécutable qui ne démarre pas) n'active rien.
	faux := filepath.Join(p.racine, "faux")
	_ = os.WriteFile(faux, []byte("#!/bin/sh\nexit 1\n"), 0o755)
	publier(6, "1.3.0", faux)
	if _, _, err := d.mettreAJour(ctx, true); err == nil || !strings.Contains(err.Error(), "auto-test") {
		t.Errorf("auto-test en échec : %v", err)
	}
	if e, _ := d.maj.Etat(); e.Courante != "1.1.0" {
		t.Errorf("une version qui ne démarre pas a été activée : %+v", e)
	}
}
