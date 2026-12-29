// souverain-agent : l'agent de bureau SouverainNet (TDR §14.4). Un seul exécutable statique, sans interface ni icône
// (CLI-09), sans télémétrie (CLI-13), qui résout uniquement les extensions de la configuration signée (CLI-06).
package main

import (
	"fmt"
	"os"

	"souverainnet/clients/agent/internal/version"
)

const aide = `souverain-agent ` + "%s" + `

Commandes :
  run                    sert le résolveur local (lancé par le service, jamais en administrateur)
  activer [-oui]         active le client sur cet appareil (demande votre accord ; sauvegarde l'état antérieur)
  activer -silencieux    sans question : refusé, sauf sur un appareil administré par une organisation (paquet N3, CLI-19)
  desactiver [-oui]      désactive le client et rétablit l'état antérieur (deux actions : la commande, puis la confirmation)
  desinstaller [-oui]    rétablit l'état antérieur et efface les données de l'agent (appelée par la désinstallation du paquet)
  statut [-json]         état local, sans accès au réseau
  actualiser             récupère la configuration signée (et les mises à jour si elles sont automatiques)
  repli [-json] <nom>    si les noms sont bloqués : cherche comment atteindre ce site (CLI-28), sans rien installer
  importer -dossier D    accepte des fichiers signés remis hors ligne (configuration, fichier d'amorçage ; CLI-03)
  publier [options] CHEMIN…  dépose un dossier, une archive (zip, tar, tar.gz) ou des fichiers (code ou base) ; l'envoi reprend où il s'est arrêté
  mettre-a-jour [-oui]   cherche une mise à jour signée ; -oui l'applique
  retour-arriere [-oui]  rétablit la version précédente
  routage appliquer|retirer   (service) règle la résolution sélective de systemd-resolved
  version [-json]        affiche la version
  auto-test              vérifie que cet exécutable fonctionne (utilisé avant toute mise à jour)
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintf(os.Stderr, aide, version.Courante)
		os.Exit(2)
	}
	var err error
	args := os.Args[2:]
	switch os.Args[1] {
	case "run":
		err = cmdRun(args)
	case "activer":
		err = cmdActiver(args)
	case "desactiver":
		err = cmdDesactiver(args)
	case "desinstaller":
		err = cmdDesinstaller(args)
	case "statut":
		err = cmdStatut(args)
	case "actualiser":
		err = cmdActualiser(args)
	case "repli":
		err = cmdRepli(args)
	case "importer":
		err = cmdImporter(args)
	case "publier":
		err = cmdPublier(args)
	case "mettre-a-jour":
		err = cmdMettreAJour(args)
	case "retour-arriere":
		err = cmdRetourArriere(args)
	case "routage":
		err = cmdRoutage(args)
	case "version":
		err = cmdVersion(args)
	case "auto-test":
		err = cmdAutoTest(args)
	case "-h", "--help", "help":
		fmt.Fprintf(os.Stdout, aide, version.Courante)
		return
	default:
		fmt.Fprintf(os.Stderr, "commande inconnue : %s\n\n"+aide, os.Args[1], version.Courante)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "souverain-agent :", err)
		os.Exit(1)
	}
}
