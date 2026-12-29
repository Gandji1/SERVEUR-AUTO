package main

import (
	"flag"
	"path/filepath"
	"runtime"
)

// chemins regroupe les dossiers de l'agent. Les essais les remplacent par des options.
type chemins struct {
	Conf    string // fourni par le paquet : amorcage.json, clés, configuration initiale
	Donnees string // écrit par l'agent : cache de configuration, versions
	Journal string // journal de l'activation (sauvegarde de l'état antérieur) ; écrit par le programme privilégié
	Binaire string // exécutable installé
	Prefixe string // préfixe des fichiers système (essais) ; vide en production
}

func parDefaut() chemins {
	switch runtime.GOOS {
	case "windows":
		return chemins{
			Conf: `C:\ProgramData\SouverainNet\conf`, Donnees: `C:\ProgramData\SouverainNet\donnees`,
			Journal: `C:\ProgramData\SouverainNet\systeme\activation.json`, Binaire: `C:\Program Files\SouverainNet\souverain-agent.exe`,
		}
	case "darwin":
		return chemins{
			Conf: "/usr/local/etc/souverain-agent", Donnees: "/usr/local/var/souverain-agent",
			Journal: "/usr/local/var/souverain-agent-systeme/activation.json", Binaire: "/usr/local/lib/souverain-agent/souverain-agent",
		}
	}
	return chemins{
		Conf: "/etc/souverain-agent", Donnees: "/var/lib/souverain-agent",
		Journal: "/var/lib/souverain-agent-systeme/activation.json", Binaire: "/usr/lib/souverain-agent/souverain-agent",
	}
}

// options déclare les options communes sur fs et rend le pointeur vers les chemins.
func options(fs *flag.FlagSet) *chemins {
	c := parDefaut()
	fs.StringVar(&c.Conf, "conf", c.Conf, "dossier de configuration du paquet")
	fs.StringVar(&c.Donnees, "donnees", c.Donnees, "dossier de données de l'agent")
	fs.StringVar(&c.Journal, "journal", c.Journal, "fichier de sauvegarde de l'état antérieur")
	fs.StringVar(&c.Binaire, "binaire", c.Binaire, "chemin de l'exécutable installé")
	fs.StringVar(&c.Prefixe, "prefixe", "", "préfixe des fichiers système (essais)")
	return &c
}

func (c *chemins) maj() string { return filepath.Join(c.Donnees, "maj") }
