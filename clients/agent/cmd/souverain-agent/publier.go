package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"

	"souverainnet/clients/agent/internal/publier"
)

type liste []string

func (l *liste) String() string     { return strings.Join(*l, ",") }
func (l *liste) Set(v string) error { *l = append(*l, v); return nil }

// cmdPublier : « souverain-agent publier <dossier|archive|fichiers…> » (APP-03, APP-05, APP-06). Le jeton d'API vient de la variable
// SOUVERAIN_JETON (jamais d'un argument, qui se lit dans la liste des processus). Rien n'est envoyé ailleurs qu'à l'adresse donnée.
func cmdPublier(args []string) error {
	fs := flag.NewFlagSet("publier", flag.ContinueOnError)
	api := fs.String("api", os.Getenv("SOUVERAIN_API"), "adresse de l'API (https://…/api/v1) ; défaut : variable SOUVERAIN_API")
	org := fs.String("organisation", os.Getenv("SOUVERAIN_ORGANISATION"), "identifiant de l'organisation (UUID) ; défaut : SOUVERAIN_ORGANISATION")
	nature := fs.String("nature", "code", "code ou base")
	app := fs.String("application", "", "application cible (UUID) : déploiement du code, ou import de la base")
	construire := fs.Bool("construire", false, "construire l'image du code déposé (BuildKit sans privilèges)")
	deployer := fs.Bool("deployer", false, "déployer l'image construite sur -application (code et base forment une paire)")
	appliquer := fs.Bool("appliquer-base", false, "appliquer la base déposée à -application, sous son code en service")
	nom := fs.String("nom-image", "app", "nom de l'image construite")
	modele := fs.String("modele", "", "modèle technique (node, php) si le paquet n'a pas de Dockerfile")
	migration := fs.String("migration", "", "identifiant de la migration jouée au déploiement")
	incompatible := fs.Bool("migration-incompatible", false, "la migration n'est pas compatible avec la version précédente : le retour arrière restaure la sauvegarde (écritures intermédiaires perdues)")
	hc := fs.String("hors-connexion", "", "le site s'ouvre-t-il sans Internet après une première visite : desactive, lecture, lecture_ecriture_differee ou ilot_local (non livré) ; absent : le manifeste reste tel qu'écrit")
	hcRoutes := fs.String("hors-connexion-routes", "", "pages disponibles hors connexion, séparées par des virgules (/catalogue,/produit/*) ; absent : tout le site pour un site statique")
	hcQuota := fs.Int("hors-connexion-quota-mo", 0, "espace maximal sur l'appareil, en Mo (1 à 1024 ; 0 : 100, défaut de la plateforme)")
	var exclure liste
	fs.Var(&exclure, "exclure", "motif à ne pas inclure dans l'archive d'un dossier (répétable, ex. .git)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	jeton := os.Getenv("SOUVERAIN_JETON")
	if *api == "" || *org == "" || jeton == "" {
		return fmt.Errorf("adresse de l'API, organisation et jeton requis (-api, -organisation, variable SOUVERAIN_JETON)")
	}
	if (*deployer || *appliquer) && *app == "" {
		return fmt.Errorf("-application requis pour déployer ou appliquer la base")
	}
	var routes []string
	for _, r := range strings.Split(*hcRoutes, ",") {
		if r = strings.TrimSpace(r); r != "" {
			routes = append(routes, r)
		}
	}
	if _, err := publier.CorpsHorsConnexion(*hc, routes, *hcQuota); err != nil {
		return err
	}
	if *hc != "" && !*deployer {
		return fmt.Errorf("-hors-connexion est joint au déploiement : ajouter -deployer et -application")
	}
	p, err := publier.Preparer(fs.Args(), *nature, exclure)
	if err != nil {
		return err
	}
	defer p.Nettoyer()
	fmt.Fprintf(os.Stderr, "paquet %s : %d octet(s), SHA-256 %s\n", p.Format, p.Taille, p.SHA256)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	o := &publier.Options{
		API: *api, Jeton: jeton, Organisation: *org, Nature: *nature, Application: *app, Construire: *construire || *deployer,
		Deployer: *deployer, HorsConnexion: *hc, HorsConnexionRoutes: routes, HorsConnexionQuotaMo: *hcQuota, AppliquerBase: *appliquer, NomImage: *nom, Modele: *modele, Migration: *migration, MigrationIncompatible: *incompatible, Journal: os.Stderr,
	}
	id, err := publier.Publier(ctx, o, p)
	if err != nil {
		return err
	}
	if err := publier.Suite(ctx, o, id); err != nil {
		return err
	}
	fmt.Println(id)
	return nil
}
