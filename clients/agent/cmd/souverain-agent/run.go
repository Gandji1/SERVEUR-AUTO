package main

import (
	"context"
	"crypto/sha256"
	"crypto/x509"
	"errors"
	"flag"
	"fmt"
	"log"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"souverainnet/clients/agent/internal/amont"
	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/dnsd"
	"souverainnet/clients/agent/internal/magasin"
	"souverainnet/clients/agent/internal/maj"
	"souverainnet/clients/agent/internal/sonde"
	"souverainnet/clients/agent/internal/version"
)

// demon est l'agent en fonctionnement. Il ne journalise jamais un nom résolu ni une adresse de client (CLI-13).
type demon struct {
	c   *chemins
	am  *config.Amorcage
	mag *magasin.Magasin
	maj *maj.Magasin

	mu      sync.Mutex
	cfg     *config.Configuration
	octets  []byte
	points  atomic.Pointer[amont.Points]
	srv     *dnsd.Serveur
	son     *sonde.Sonde
	relance chan string // chemin d'un nouvel exécutable à lancer
}

// racinesEssai remplace le lot de confiance dans les essais ; toujours nil dans l'agent livré.
var racinesEssai *x509.CertPool

// racines rend le lot de confiance de l'agent pour SES connexions : le système et les racines contraintes de la
// configuration signée.
func racines(cfg *config.Configuration) *x509.CertPool {
	p, err := x509.SystemCertPool()
	if err != nil || p == nil {
		p = x509.NewCertPool()
	}
	for _, r := range cfg.Racines {
		p.AppendCertsFromPEM([]byte(r))
	}
	if racinesEssai != nil { // essais seulement : certificat d'un serveur d'essai
		p = racinesEssai
	}
	return p
}

// hotesAutorises : les seuls hôtes que l'agent contactera de lui-même (CLI-07, CLI-13) : amorçage, mise à jour,
// points de résolution de la configuration signée.
func hotesAutorises(am *config.Amorcage, cfg *config.Configuration) func(string) bool {
	set := map[string]bool{amont.URLHote(am.URLConfiguration): true}
	if am.URLMiseAJour != "" {
		set[amont.URLHote(am.URLMiseAJour)] = true
	}
	for _, p := range cfg.Resolveurs {
		set[amont.URLHote(p.URL)] = true
	}
	return func(h string) bool { return set[h] }
}

func (d *demon) recharger() error {
	cfg, octets, err := d.mag.Charger()
	if err != nil {
		return err
	}
	pool := racines(cfg)
	ok := hotesAutorises(d.am, cfg)
	pts := amont.Fabrique(cfg, func(p config.Point) *http.Client {
		return amont.NouveauClientHTTP(pool, p.SPKI256, ok)
	})
	d.mu.Lock()
	d.cfg, d.octets = cfg, octets
	d.mu.Unlock()
	d.points.Store(&pts)
	if d.srv != nil {
		d.srv.Remplacer(&dnsd.Etat{Extensions: cfg.EnsembleExtensions()})
	}
	if d.son != nil {
		d.son.Remplacer(etatSonde(cfg, octets))
	}
	return nil
}

func etatSonde(cfg *config.Configuration, octets []byte) *sonde.Etat {
	return &sonde.Etat{Origines: cfg.Sonde.Origines, Empreinte: sha256.Sum256(octets), Version: version.Courante}
}

func (d *demon) clientConfig() *http.Client {
	d.mu.Lock()
	cfg := d.cfg
	d.mu.Unlock()
	return amont.NouveauClientHTTP(racines(cfg), nil, hotesAutorises(d.am, cfg))
}

// refuserAdministrateur : l'agent ne tourne jamais avec les droits d'administration (CLI-14). euid vaut -1 sous Windows.
func refuserAdministrateur(euid int) error {
	if runtime.GOOS != "windows" && euid == 0 {
		return errors.New("refus : l'agent ne s'exécute jamais en administrateur (CLI-14) ; utilisez le service")
	}
	return nil
}

func cmdRun(args []string) error {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	c := options(fs)
	ecoute := fs.String("ecoute", "", "adresse:port d'écoute (essais) ; sinon l'adresse de l'amorçage, port 53")
	if err := fs.Parse(args); err != nil {
		return err
	}
	// Privilèges minimaux (CLI-14) : jamais en administrateur. Le service accorde seulement le droit d'ouvrir le port 53.
	if err := refuserAdministrateur(os.Geteuid()); err != nil {
		return err
	}
	// CLI-08 : mémoire au repos ≤ 30 Mo.
	debug.SetMemoryLimit(24 << 20)
	debug.SetGCPercent(50)

	am, err := config.LireAmorcage(c.Conf)
	if err != nil {
		return err
	}
	d := &demon{c: c, am: am, mag: &magasin.Magasin{Conf: c.Conf, Donnees: c.Donnees},
		maj: &maj.Magasin{Dir: c.maj(), Binaire: nomBinaire()}, relance: make(chan string, 1)}
	if err := d.recharger(); err != nil {
		return err
	}
	// Choix de la version à exécuter (mise à jour posée, retour arrière automatique).
	if nouveau, err := d.choisirVersion(); err == nil && nouveau != "" {
		return relancer(nouveau, append([]string{nouveau}, os.Args[1:]...))
	}

	adresse := *ecoute
	if adresse == "" {
		adresse = net.JoinHostPort(am.Adresse, strconv.Itoa(am.Port))
	}
	chaine := &amont.Chaine{
		Points:        func() amont.Points { return *d.points.Load() },
		ResolveursLAN: func() []string { return amont.ResolveursLocaux() },
	}
	d.srv, err = dnsd.Nouveau(adresse, &dnsd.Etat{Extensions: d.cfg.EnsembleExtensions()}, chaine)
	if err != nil {
		return err
	}
	ctx, arret := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer arret()
	if err := d.srv.Demarrer(ctx); err != nil {
		return fmt.Errorf("écoute impossible : %w", err)
	}
	defer d.srv.Arreter()

	// Sonde d'activité (CLI-17) : même adresse de bouclage, port propre.
	d.son = sonde.Nouvelle(etatSonde(d.cfg, d.octets))
	if len(d.cfg.Sonde.Origines) > 0 {
		hote, _, _ := net.SplitHostPort(adresse)
		if s, err := sonde.Serveur(net.JoinHostPort(hote, strconv.Itoa(d.cfg.PortSonde())), d.son); err == nil {
			go func() { _ = s.ListenAndServe() }()
			defer func() { _ = s.Close() }()
		}
	}
	_ = d.maj.Confirmer() // le démarrage a réussi : la version posée est confirmée
	log.Printf("agent démarré : version %s, série %d", version.Courante, d.cfg.Serie)

	hup := make(chan os.Signal, 1)
	signal.Notify(hup, syscall.SIGHUP)
	minuteur := time.NewTimer(d.prochaine())
	defer minuteur.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-hup:
			if err := d.recharger(); err != nil {
				log.Printf("rechargement refusé : %v", err)
			}
		case nouveau := <-d.relance:
			d.srv.Arreter()
			return relancer(nouveau, append([]string{nouveau}, os.Args[1:]...))
		case <-minuteur.C:
			d.actualiser(ctx)
			minuteur.Reset(d.prochaine())
		}
	}
}

// prochaine rend le délai avant la PROCHAINE (et seule) activité périodique : au plus une fois par intervalle
// (≥ 1 h, CLI-08), avec une dispersion de ±10 % qui ne descend jamais sous l'intervalle.
func (d *demon) prochaine() time.Duration {
	iv := time.Duration(d.am.IntervalleHeures) * time.Hour
	return iv + time.Duration(rand.Int64N(int64(iv)/5+1))
}

// actualiser : récupère la configuration signée, puis, si la mise à jour est automatique, le paquet signé.
func (d *demon) actualiser(ctx context.Context) {
	ctx, annuler := context.WithTimeout(ctx, 2*time.Minute)
	defer annuler()
	if err := d.recupererConfiguration(ctx); err != nil && !errors.Is(err, errRien) {
		log.Printf("configuration : %v", err)
	}
	if d.am.URLMiseAJour != "" && d.am.MiseAJourAutomatique {
		if chemin, _, err := d.mettreAJour(ctx, true); err != nil {
			if !errors.Is(err, maj.ErrAncienne) && !errors.Is(err, maj.ErrSerie) {
				log.Printf("mise à jour : %v", err)
			}
		} else if chemin != "" {
			select {
			case d.relance <- chemin:
			default:
			}
		}
	}
}

var errRien = errors.New("configuration inchangée")

func (d *demon) recupererConfiguration(ctx context.Context) error {
	cl := d.clientConfig()
	octets, err := maj.Telecharger(ctx, cl, d.am.URLConfiguration, 1<<20)
	if err != nil {
		return err
	}
	sig, err := maj.Telecharger(ctx, cl, d.am.URLConfiguration+".sig", 4096)
	if err != nil {
		return err
	}
	_, ancienne, _ := d.mag.Charger()
	if _, err := d.mag.Accepter(octets, string(sig)); err != nil {
		return err
	}
	if magasin.MemeOctets(ancienne, octets) {
		return errRien
	}
	return d.recharger()
}

// choisirVersion applique le retour arrière automatique puis rend l'exécutable à lancer à la place de celui-ci.
func (d *demon) choisirVersion() (string, error) {
	rev := d.cfg.Revocations.Versions
	if _, err := d.maj.Tenter(rev); err != nil {
		return "", err
	}
	chemin := d.maj.Choisir(version.MustCourante(), rev)
	moi, _ := os.Executable()
	if chemin == "" || (moi != "" && filepath.Clean(moi) == filepath.Clean(chemin)) {
		return "", nil
	}
	return chemin, nil
}
