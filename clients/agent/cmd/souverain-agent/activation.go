package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"souverainnet/clients/agent/internal/administre"
	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/magasin"
	"souverainnet/clients/agent/internal/maj"
	"souverainnet/clients/agent/internal/systeme"
	"souverainnet/clients/agent/internal/version"
)

// texteInstallation est le « Ce que cela installe » (CLI-01) : composants, certificat, données, suppression.
func texteInstallation(c *config.Configuration, am *config.Amorcage) string {
	var b strings.Builder
	fmt.Fprintf(&b, "SouverainNet : accès direct aux sites de l'écosystème\n\n")
	fmt.Fprintf(&b, "Composant : un petit service local (souverain-agent %s), sans interface ni icône.\n", version.Courante)
	fmt.Fprintf(&b, "Il ne résout que les extensions : .%s\n", strings.Join(c.Extensions, ", ."))
	fmt.Fprintf(&b, "Tous les autres noms (Google, WhatsApp, vos banques, etc.) continuent d'utiliser votre réseau habituel, sans passer par lui.\n")
	if len(c.Racines) > 0 {
		fmt.Fprintf(&b, "Certificat : %d racine(s) ajoutée(s) à la confiance de cet appareil, techniquement limitée(s) aux extensions ci-dessus.\n", len(c.Racines))
	} else {
		fmt.Fprintf(&b, "Certificat : aucun.\n")
	}
	fmt.Fprintf(&b, "Données : aucune télémétrie, aucun historique ; seule la configuration signée est conservée sur l'appareil.\n")
	if am.MiseAJourAutomatique {
		fmt.Fprintf(&b, "Mises à jour : récupérées toutes les %d h au plus, installées seulement si elles sont signées et plus récentes.\n", am.IntervalleHeures)
	}
	fmt.Fprintf(&b, "Suppression : « souverain-agent desactiver » (deux actions) ou la désinstallation du paquet rétablit l'état antérieur de l'appareil, certificat compris.\n")
	return b.String()
}

// consentement obtient l'accord explicite de la personne (INV-03) : -oui, ou réponse « o » sur l'entrée standard.
func consentement(question string, oui bool, entree io.Reader) bool {
	if oui {
		return true
	}
	fmt.Fprint(os.Stderr, question+" [o/N] ")
	l, _ := bufio.NewReader(entree).ReadString('\n')
	l = strings.ToLower(strings.TrimSpace(l))
	return l == "o" || l == "oui"
}

func chargerTout(c *chemins) (*config.Configuration, []byte, *config.Amorcage, error) {
	am, err := config.LireAmorcage(c.Conf)
	if err != nil {
		return nil, nil, nil, err
	}
	m := &magasin.Magasin{Conf: c.Conf, Donnees: c.Donnees}
	cfg, octets, err := m.Charger()
	if err != nil {
		return nil, nil, nil, err
	}
	return cfg, octets, am, nil
}

func racinesDe(cfg *config.Configuration) []systeme.Racine {
	var r []systeme.Racine
	for _, p := range cfg.Racines {
		h := sha256.Sum256([]byte(p))
		r = append(r, systeme.Racine{Nom: "r" + hex.EncodeToString(h[:6]), PEM: []byte(p)})
	}
	return r
}

// executeur lance les commandes système ; les essais le remplacent pour ne jamais toucher à la machine qui les exécute.
var executeur systeme.Executeur = systeme.Systeme{}

func moteur(c *chemins) *systeme.Moteur {
	return &systeme.Moteur{Exec: executeur, Journal: c.Journal}
}

func exigerAdministrateur(c *chemins) error {
	if runtime.GOOS != "windows" && os.Geteuid() != 0 && c.Prefixe == "" {
		return errors.New("cette commande modifie l'appareil : lancez-la avec les droits d'administration (sudo)")
	}
	return nil
}

// errSilencieuxRefuse : CLI-19. Une activation sans question n'existe que pour l'organisation qui administre l'appareil.
var errSilencieuxRefuse = errors.New("activation silencieuse refusée (CLI-19) : sans confirmation visible, elle n'est permise " +
	"qu'à une organisation qui administre cet appareil (paquet N3, décision signée). Lancez « souverain-agent activer » et répondez à la question")

// decisionN3 rend la décision signée de l'organisation (nil sur un appareil ordinaire). Un fichier présent mais qui ne
// s'authentifie pas rend ErrInvalide : il n'ouvre rien.
func decisionN3(c *chemins) (*administre.Decision, error) {
	m := &magasin.Magasin{Conf: c.Conf, Donnees: c.Donnees}
	cles, err := m.ClesAmorcage()
	if err != nil {
		cles = nil
	}
	if cfg, _, err := m.Charger(); err == nil {
		if k, err := cfg.Cles(); err == nil {
			cles = append(cles, k...)
		}
	}
	d, err := administre.Lire(c.Conf, cles)
	if errors.Is(err, administre.ErrAbsente) {
		return nil, nil
	}
	return d, err
}

// journalN3 écrit dans le journal local d'un appareil administré ; sans décision, il ne fait rien (CLI-13).
func journalN3(c *chemins, d *administre.Decision) func(evenement, resultat string) {
	if d == nil {
		return func(string, string) {}
	}
	j := administre.Journal{Chemin: filepath.Join(c.Donnees, "journal-local.log")}
	return func(evenement, resultat string) {
		if err := j.Ajouter(evenement, d.Organisation, resultat); err != nil {
			fmt.Fprintln(os.Stderr, "note : journal local :", err)
		}
	}
}

func resultat(err error) string {
	if err != nil {
		return "echec"
	}
	return "ok"
}

func cmdActiver(args []string) error {
	fs := flag.NewFlagSet("activer", flag.ContinueOnError)
	c := options(fs)
	oui := fs.Bool("oui", false, "accord explicite, sans question")
	silencieux := fs.Bool("silencieux", false, "sans question : réservé à un appareil administré (paquet N3, CLI-19, CLI-26)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if err := exigerAdministrateur(c); err != nil {
		return err
	}
	cfg, _, am, err := chargerTout(c)
	if err != nil {
		return err
	}
	dec, errDec := decisionN3(c)
	trace := journalN3(c, dec)
	if *silencieux && (dec == nil || errDec != nil) {
		return errSilencieuxRefuse // rien n'est modifié, rien n'est écrit
	}
	fmt.Fprintln(os.Stderr, texteInstallation(cfg, am))
	if *silencieux {
		fmt.Fprintf(os.Stderr, "Activation décidée par l'organisation « %s », propriétaire de cet appareil (journal local : %s).\n",
			dec.Organisation, filepath.Join(c.Donnees, "journal-local.log"))
	} else if !consentement("Activer SouverainNet sur cet appareil ?", *oui, os.Stdin) {
		trace("activation_refusee", "ok")
		return errors.New("activation refusée : rien n'a été modifié")
	}
	pl, err := systeme.ParPlateforme(runtime.GOOS, systeme.Params{
		Extensions: cfg.Extensions, Adresse: am.Adresse, Port: am.Port, Racines: racinesDe(cfg), Binaire: c.Binaire, Prefixe: c.Prefixe,
	})
	if err != nil {
		return err
	}
	ctx, annuler := signal.NotifyContext(context.Background(), os.Interrupt)
	defer annuler()
	notes, err := moteur(c).Appliquer(ctx, pl)
	for _, n := range notes {
		fmt.Fprintln(os.Stderr, "note :", n)
	}
	trace("activation", resultat(err))
	if err != nil {
		return fmt.Errorf("activation annulée, état antérieur rétabli : %w", err)
	}
	fmt.Println("SouverainNet est activé. Pour le désactiver : souverain-agent desactiver")
	return nil
}

func cmdDesactiver(args []string) error {
	fs := flag.NewFlagSet("desactiver", flag.ContinueOnError)
	c := options(fs)
	oui := fs.Bool("oui", false, "confirmation, sans question")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if err := exigerAdministrateur(c); err != nil {
		return err
	}
	m := moteur(c)
	dec, _ := decisionN3(c)
	trace := journalN3(c, dec)
	if !m.Actif() {
		fmt.Println("SouverainNet n'est pas activé : rien à faire.")
		return nil
	}
	// Action 1 : cette commande. Action 2 : la confirmation.
	if !consentement("Désactiver SouverainNet et rétablir l'état antérieur de l'appareil ?", *oui, os.Stdin) {
		return errors.New("désactivation refusée : rien n'a été modifié")
	}
	notes, err := m.Retirer(context.Background())
	for _, n := range notes {
		fmt.Fprintln(os.Stderr, "note :", n)
	}
	trace("desactivation", resultat(err))
	if err != nil {
		return err
	}
	fmt.Println("SouverainNet est désactivé ; l'état antérieur de l'appareil est rétabli.")
	return nil
}

func cmdDesinstaller(args []string) error {
	fs := flag.NewFlagSet("desinstaller", flag.ContinueOnError)
	c := options(fs)
	oui := fs.Bool("oui", false, "confirmation, sans question")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if err := exigerAdministrateur(c); err != nil {
		return err
	}
	if !consentement("Désinstaller SouverainNet et rétablir l'état antérieur de l'appareil ?", *oui, os.Stdin) {
		return errors.New("désinstallation refusée")
	}
	m := moteur(c)
	dec, _ := decisionN3(c)
	trace := journalN3(c, dec)
	if m.Actif() {
		notes, err := m.Retirer(context.Background())
		for _, n := range notes {
			fmt.Fprintln(os.Stderr, "note :", n)
		}
		if err != nil {
			trace("desinstallation", "echec")
			return err // le journal reste : la désinstallation peut être rejouée
		}
	}
	trace("desinstallation", "ok") // le journal local part avec les données : la désinstallation est complète (CLI-26)
	for _, d := range []string{c.Donnees} {
		if err := os.RemoveAll(d); err != nil {
			return err
		}
	}
	if d := dossierDe(c.Journal); d != "" {
		_ = os.Remove(d) // dossier du journal, retiré s'il est vide
	}
	fmt.Println("SouverainNet est retiré ; l'état antérieur de l'appareil est rétabli.")
	return nil
}

func dossierDe(p string) string {
	i := strings.LastIndexAny(p, `/\`)
	if i < 0 {
		return ""
	}
	return p[:i]
}

func cmdStatut(args []string) error {
	fs := flag.NewFlagSet("statut", flag.ContinueOnError)
	c := options(fs)
	js := fs.Bool("json", false, "sortie JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	st := map[string]any{"version": version.Courante, "active": moteur(c).Actif()}
	if cfg, octets, _, err := chargerTout(c); err == nil {
		h := sha256.Sum256(octets)
		st["serie_configuration"] = cfg.Serie
		st["extensions"] = cfg.Extensions
		st["empreinte_configuration"] = hex.EncodeToString(h[:])
		st["version_revoquee"] = cfg.VersionRevoquee(version.MustCourante())
	} else {
		st["configuration"] = "indisponible : " + err.Error()
	}
	if d, err := decisionN3(c); err != nil {
		st["administre"] = "décision d'organisation invalide : ignorée"
	} else if d != nil {
		st["administre"] = d.Organisation
	}
	if cfg, _, _, err := chargerTout(c); err == nil {
		st["repli_configure"] = cfg.ExigerRepli() == nil
	}
	me := &maj.Magasin{Dir: c.maj(), Binaire: nomBinaire()}
	if e, err := me.Etat(); err == nil {
		st["version_posee"] = e.Courante
		st["version_precedente"] = e.Precedente
	}
	if *js {
		return json.NewEncoder(os.Stdout).Encode(st)
	}
	fmt.Printf("version %s ; activé : %v\n", st["version"], st["active"])
	if s, ok := st["serie_configuration"]; ok {
		fmt.Printf("configuration série %v, extensions : %v\n", s, st["extensions"])
	} else {
		fmt.Println(st["configuration"])
	}
	if st["version_revoquee"] == true {
		fmt.Println("ATTENTION : cette version est révoquée ; mettez à jour (souverain-agent mettre-a-jour -oui).")
	}
	return nil
}

func cmdVersion(args []string) error {
	fs := flag.NewFlagSet("version", flag.ContinueOnError)
	js := fs.Bool("json", false, "sortie JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *js {
		return json.NewEncoder(os.Stdout).Encode(map[string]string{"version": version.Courante, "os": runtime.GOOS, "arch": runtime.GOARCH})
	}
	fmt.Println(version.Courante)
	return nil
}

func nomBinaire() string {
	if runtime.GOOS == "windows" {
		return "souverain-agent.exe"
	}
	return "souverain-agent"
}

func cmdRoutage(args []string) error {
	if len(args) < 1 || (args[0] != "appliquer" && args[0] != "retirer") {
		return errors.New("routage appliquer|retirer")
	}
	fs := flag.NewFlagSet("routage", flag.ContinueOnError)
	c := options(fs)
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	if runtime.GOOS != "linux" {
		return errors.New("le routage par systemd-resolved ne concerne que Linux")
	}
	cfg, _, am, err := chargerTout(c)
	if err != nil {
		return err
	}
	appliquer, retirer := systeme.RoutageLinux(cfg.Extensions, am.Adresse)
	ctx, annuler := context.WithTimeout(context.Background(), 30*time.Second)
	defer annuler()
	cmds := appliquer
	if args[0] == "retirer" {
		cmds = retirer
	}
	ex := executeur
	for i, a := range cmds {
		code, sortie, err := ex.Lancer(ctx, a)
		// La création de l'interface peut déjà exister (redémarrage) ; le retrait ne doit jamais bloquer l'arrêt.
		if (err != nil || code != 0) && args[0] == "appliquer" && i > 0 {
			return fmt.Errorf("%s : code %d : %s", a[0], code, strings.TrimSpace(sortie))
		}
	}
	return nil
}
