package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"time"

	"souverainnet/clients/agent/internal/amont"
	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/magasin"
	"souverainnet/clients/agent/internal/repli"
	"souverainnet/clients/agent/internal/signature"
)

// dossierHorsLigne : où se pose le fichier d'amorçage signé remis hors ligne (CLI-03, N4).
func (c *chemins) horsLigne() string { return filepath.Join(c.Donnees, "hors-ligne") }

// chaineRepli assemble la chaîne de CLI-28 pour cet appareil : la configuration signée donne le plan, les points DNS
// sur le port 443 et la confiance TLS ; le fichier hors ligne vient du dossier de l'appareil.
func chaineRepli(c *chemins, cfg *config.Configuration) (*repli.Chaine, error) {
	if err := cfg.ExigerRepli(); err != nil {
		return nil, err
	}
	pool := racines(cfg)
	hotes := map[string]bool{}
	for _, p := range cfg.Resolveurs {
		hotes[amont.URLHote(p.URL)] = true
	}
	pts := repli.Points443(cfg, func(p config.Point) *http.Client {
		return amont.NouveauClientHTTP(pool, p.SPKI256, func(h string) bool { return hotes[h] })
	})
	m := &magasin.Magasin{Conf: c.Conf, Donnees: c.Donnees}
	return &repli.Chaine{
		Plan:     cfg.Repli,
		Racines:  pool,
		Resoudre: repli.ResoudreVia(pts),
		ChargerHorsLigne: repli.DepuisDossier(c.horsLigne(), func() ([]signature.Cle, error) {
			cles, err := cfg.Cles()
			if err != nil {
				return nil, err
			}
			if k, err := m.ClesAmorcage(); err == nil {
				cles = append(cles, k...)
			}
			return cles, nil
		}, cfg.EnsembleExtensions()),
	}, nil
}

// cmdRepli : « comment atteindre ce site si les noms sont bloqués ? » Il observe et rend une adresse ; il n'installe
// rien et ne modifie rien (INV-03, CLI-19). Seul un nom d'une extension déclarée est accepté (CLI-06, INV-02).
func cmdRepli(args []string) error {
	fs := flag.NewFlagSet("repli", flag.ContinueOnError)
	c := options(fs)
	js := fs.Bool("json", false, "sortie JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("usage : souverain-agent repli [-json] <nom.extension>")
	}
	nom := strings.ToLower(fs.Arg(0))
	cfg, _, _, err := chargerTout(c)
	if err != nil {
		return err
	}
	if _, ok := cfg.EnsembleExtensions()[nom[strings.LastIndex(nom, ".")+1:]]; !ok {
		return errors.New("ce nom n'appartient à aucune extension de la configuration signée : refusé, aucun paquet n'est parti (CLI-06)")
	}
	ch, err := chaineRepli(c, cfg)
	if err != nil {
		return err
	}
	ctx, annuler := signal.NotifyContext(context.Background(), os.Interrupt)
	defer annuler()
	ctx, annuler2 := context.WithTimeout(ctx, 90*time.Second)
	defer annuler2()
	res, errChaine := ch.Atteindre(ctx, nom)
	return afficherRepli(os.Stdout, res, errChaine, *js)
}

func afficherRepli(w io.Writer, res *repli.Resultat, errChaine error, js bool) error {
	if js {
		sortie := map[string]any{"atteint": errChaine == nil}
		if res != nil {
			sortie["etape"], sortie["url"], sortie["adresses"], sortie["essais"] = res.Etape, res.URL, res.Adresses, res.Essais
		}
		if errChaine != nil {
			sortie["erreur"] = errChaine.Error()
		}
		if err := json.NewEncoder(w).Encode(sortie); err != nil {
			return err
		}
		return errChaine
	}
	if res != nil {
		for _, e := range res.Essais {
			etat := "échec"
			if e.Succes {
				etat = "ok"
			}
			ech := ""
			if e.AvecECH {
				ech = " (avec ECH)"
			}
			fmt.Fprintf(w, "%-24s %-40s %s%s %s\n", e.Etape, e.Cible, etat, ech, e.Detail)
		}
	}
	if errChaine != nil {
		return errChaine
	}
	switch {
	case res.URL != "":
		fmt.Fprintf(w, "Atteint par « %s » : %s\n", res.Etape, res.URL)
	default:
		fmt.Fprintf(w, "Atteint par « %s » : %v\n", res.Etape, res.Adresses)
	}
	return nil
}

// cmdImporter : distribution hors ligne (N4, CLI-03, CLI-21). Le dossier remis (clé USB, portail du réseau local,
// fichier reçu) contient `amorcage.json` et sa signature, et/ou `configuration.json` et sa signature. Rien n'est
// copié avant d'avoir été vérifié par les clés de confiance de cet appareil.
func cmdImporter(args []string) error {
	fs := flag.NewFlagSet("importer", flag.ContinueOnError)
	c := options(fs)
	dossier := fs.String("dossier", "", "dossier contenant les fichiers signés remis hors ligne")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *dossier == "" {
		return errors.New("usage : souverain-agent importer -dossier <dossier>")
	}
	cfg, _, _, err := chargerTout(c)
	if err != nil {
		return err
	}
	m := &magasin.Magasin{Conf: c.Conf, Donnees: c.Donnees}
	fait := false
	if b, err := os.ReadFile(filepath.Join(*dossier, "configuration.json")); err == nil {
		sig, err := os.ReadFile(filepath.Join(*dossier, "configuration.json.sig"))
		if err != nil {
			return errors.New("configuration.json sans sa signature : refusé")
		}
		if _, err := m.Accepter(b, string(sig)); err != nil {
			return fmt.Errorf("configuration remise hors ligne refusée : %w", err)
		}
		fmt.Println("Configuration signée acceptée.")
		fait = true
	}
	if _, err := os.Stat(filepath.Join(*dossier, "amorcage.json")); err == nil {
		cles, err := cfg.Cles()
		if err != nil {
			return err
		}
		if k, err := m.ClesAmorcage(); err == nil {
			cles = append(cles, k...)
		}
		if _, _, err := repli.LireFichierSigne(*dossier, cles, cfg.EnsembleExtensions()); err != nil {
			return fmt.Errorf("fichier d'amorçage remis hors ligne refusé : %w", err)
		}
		if err := os.MkdirAll(c.horsLigne(), 0o750); err != nil {
			return err
		}
		for _, f := range []string{"amorcage.json", "amorcage.json.sig", "amorcage.json.sha256"} {
			if b, err := os.ReadFile(filepath.Join(*dossier, f)); err == nil {
				if err := os.WriteFile(filepath.Join(c.horsLigne(), f), b, 0o640); err != nil {
					return err
				}
			}
		}
		fmt.Println("Fichier d'amorçage signé accepté.")
		fait = true
	}
	if !fait {
		return errors.New("rien à importer : ni configuration.json ni amorcage.json dans ce dossier")
	}
	return nil
}
