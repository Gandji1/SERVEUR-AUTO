package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/dnsd"
	"souverainnet/clients/agent/internal/magasin"
	"souverainnet/clients/agent/internal/maj"
	"souverainnet/clients/agent/internal/version"
)

func plateforme() string { return runtime.GOOS + "-" + runtime.GOARCH }

// autoTestExterne lance le nouvel exécutable en « auto-test » : il doit annoncer la version attendue.
func autoTestExterne(c *chemins) maj.AutoTest {
	return func(ctx context.Context, chemin, attendue string) error {
		ctx, annuler := context.WithTimeout(ctx, 20*time.Second)
		defer annuler()
		out, err := exec.CommandContext(ctx, chemin, "auto-test", "-conf", c.Conf, "-donnees", c.Donnees).Output()
		if err != nil {
			return err
		}
		var r struct {
			Version string `json:"version"`
			OK      bool   `json:"ok"`
		}
		if err := json.Unmarshal(out, &r); err != nil || !r.OK || r.Version != attendue {
			return fmt.Errorf("auto-test : réponse inattendue %q", strings.TrimSpace(string(out)))
		}
		return nil
	}
}

// mettreAJour cherche un manifeste signé ; s'il est acceptable et appliquer est vrai, pose la nouvelle version et
// rend son chemin. Les refus de CLI-11 sont des erreurs typées de maj.
func (d *demon) mettreAJour(ctx context.Context, appliquer bool) (chemin, rapport string, err error) {
	if d.am.URLMiseAJour == "" {
		return "", "", errors.New("aucune adresse de mise à jour dans l'amorçage")
	}
	cl := d.clientConfig()
	octets, err := maj.Telecharger(ctx, cl, d.am.URLMiseAJour, 1<<20)
	if err != nil {
		return "", "", err
	}
	sig, err := maj.Telecharger(ctx, cl, d.am.URLMiseAJour+".sig", 4096)
	if err != nil {
		return "", "", err
	}
	d.mu.Lock()
	cfg := d.cfg
	d.mu.Unlock()
	cles, err := cfg.ClesMAJ()
	if err != nil {
		return "", "", err
	}
	v, err := d.maj.Verifier(octets, string(sig), cles, version.MustCourante(), cfg.Revocations.Versions, plateforme())
	if err != nil {
		return "", "", err
	}
	rapport = "version " + v.Manifeste.VersionAgent + " disponible"
	if !appliquer {
		return "", rapport, nil
	}
	if err := d.maj.Appliquer(ctx, v, cl, autoTestExterne(d.c)); err != nil {
		return "", rapport, err
	}
	return d.maj.Chemin(v.Manifeste.VersionAgent), rapport + " : installée", nil
}

func nouveauDemon(c *chemins) (*demon, error) {
	am, err := config.LireAmorcage(c.Conf)
	if err != nil {
		return nil, err
	}
	d := &demon{c: c, am: am, mag: &magasin.Magasin{Conf: c.Conf, Donnees: c.Donnees},
		maj: &maj.Magasin{Dir: c.maj(), Binaire: nomBinaire()}, relance: make(chan string, 1)}
	return d, d.recharger()
}

func cmdActualiser(args []string) error {
	fs := flag.NewFlagSet("actualiser", flag.ContinueOnError)
	c := options(fs)
	if err := fs.Parse(args); err != nil {
		return err
	}
	d, err := nouveauDemon(c)
	if err != nil {
		return err
	}
	ctx, annuler := context.WithTimeout(context.Background(), 2*time.Minute)
	defer annuler()
	if err := d.recupererConfiguration(ctx); err != nil {
		if errors.Is(err, errRien) {
			fmt.Println("configuration inchangée")
			return nil
		}
		return err
	}
	fmt.Printf("configuration actualisée : série %d\n", d.cfg.Serie)
	return nil
}

func cmdMettreAJour(args []string) error {
	fs := flag.NewFlagSet("mettre-a-jour", flag.ContinueOnError)
	c := options(fs)
	oui := fs.Bool("oui", false, "applique la mise à jour")
	if err := fs.Parse(args); err != nil {
		return err
	}
	d, err := nouveauDemon(c)
	if err != nil {
		return err
	}
	ctx, annuler := context.WithTimeout(context.Background(), 5*time.Minute)
	defer annuler()
	_, rapport, err := d.mettreAJour(ctx, *oui)
	if err != nil {
		return err
	}
	fmt.Println(rapport)
	if *oui {
		fmt.Println("redémarrez le service pour l'exécuter : l'agent le choisira au démarrage.")
	}
	return nil
}

func cmdRetourArriere(args []string) error {
	fs := flag.NewFlagSet("retour-arriere", flag.ContinueOnError)
	c := options(fs)
	oui := fs.Bool("oui", false, "confirmation, sans question")
	if err := fs.Parse(args); err != nil {
		return err
	}
	d, err := nouveauDemon(c)
	if err != nil {
		return err
	}
	if !consentement("Rétablir la version précédente de l'agent ?", *oui, os.Stdin) {
		return errors.New("retour arrière refusé")
	}
	v, err := d.maj.RetourArriere(d.cfg.Revocations.Versions)
	if err != nil {
		return err
	}
	if v == "" {
		v = "du paquet (" + version.Courante + ")"
	}
	fmt.Println("version rétablie :", v, "; redémarrez le service")
	return nil
}

// cmdAutoTest vérifie ce binaire sans réseau : la configuration se charge, le résolveur lie une adresse de
// bouclage, répond à une extension et refuse un autre nom.
func cmdAutoTest(args []string) error {
	fs := flag.NewFlagSet("auto-test", flag.ContinueOnError)
	c := options(fs)
	if err := fs.Parse(args); err != nil {
		return err
	}
	cfg, _, _, err := chargerTout(c)
	if err != nil {
		return err
	}
	srv, err := dnsd.Nouveau("127.0.0.1:0", &dnsd.Etat{Extensions: cfg.EnsembleExtensions()}, repondeurFixe{})
	if err != nil {
		return err
	}
	ctx, annuler := context.WithTimeout(context.Background(), 10*time.Second)
	defer annuler()
	if err := srv.Demarrer(ctx); err != nil {
		return err
	}
	defer srv.Arreter()
	adr, _ := srv.Adresse()
	ok := true
	for nom, attendu := range map[string]int{cfg.Extensions[0]: dnsd.RcodeOK, "exemple.test-hors-extension": dnsd.RcodeRefused} {
		rc, err := interroger(ctx, adr, nom)
		ok = ok && err == nil && rc == attendu
	}
	if !ok {
		return errors.New("auto-test en échec")
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]any{"version": version.Courante, "ok": true})
}

type repondeurFixe struct{}

func (repondeurFixe) Resoudre(_ context.Context, req []byte) ([]byte, error) {
	r := append([]byte(nil), req...)
	r[2] |= 0x80
	return r, nil
}

func interroger(ctx context.Context, adresse, nom string) (int, error) {
	var req []byte
	req = append(req, 0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0)
	for _, e := range strings.Split(nom, ".") {
		req = append(req, byte(len(e)))
		req = append(req, e...)
	}
	req = append(req, 0, 0, 1, 0, 1)
	var dl net.Dialer
	cn, err := dl.DialContext(ctx, "udp", adresse)
	if err != nil {
		return -1, err
	}
	defer func() { _ = cn.Close() }()
	_ = cn.SetDeadline(time.Now().Add(3 * time.Second))
	if _, err = cn.Write(req); err != nil {
		return -1, err
	}
	buf := make([]byte, 512)
	n, err := cn.Read(buf)
	if err != nil || n < 12 {
		return -1, errors.New("pas de réponse")
	}
	return int(buf[3] & 0x0F), nil
}
