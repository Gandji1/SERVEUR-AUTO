// Package systeme : les modifications que l'activation fait sur l'appareil, décrites comme DONNÉES (un plan), puis
// exécutées par un moteur qui sauvegarde l'état antérieur AVANT chaque modification et sait tout défaire (CLI-10,
// CLI-16, INV-03). Les plans de Windows et de macOS sont du texte vérifiable partout ; leur exécution sur un vrai
// appareil est « non vérifiée » (docs/exploitation/client-agent.md).
package systeme

import (
	"crypto/sha1" //nolint:gosec // empreinte d'identification d'un certificat pour certutil, pas une protection
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"fmt"
	"os"
	"strconv"
	"strings"
)

// Racine est un certificat que l'utilisateur accepte d'installer (contraint aux extensions : config.LireRacine).
type Racine struct {
	Nom string // [a-z0-9-]+, nom de fichier
	PEM []byte
}

// Params décrit l'activation demandée.
type Params struct {
	Extensions []string
	Adresse    string // adresse de bouclage de l'agent, ex. 127.0.53.1
	Port       int    // port de l'agent ; 53 par défaut (macOS : port non privilégié)
	Racines    []Racine
	Binaire    string // chemin du binaire installé
	Prefixe    string // préfixe des fichiers système (essais) ; vide en production
}

// Op est une modification. Exactement une des trois formes : Fichier, Capturer ou Argv.
type Op struct {
	Desc string
	// Fichier : écrit Contenu ; l'état antérieur est sauvegardé puis restauré.
	Fichier string
	Contenu []byte
	Mode    os.FileMode
	// Capturer : fichier que les commandes modifient indirectement ; sauvegardé et restauré à la fin.
	Capturer string
	// Argv : commande ; Annulation la défait ; DejaFait (code 0) dit que l'état voulu existait déjà (rien à défaire).
	Argv        []string
	Annulation  []string
	DejaFait    []string
	Optionnelle bool // commande absente ou en échec : consigné, sans arrêter l'activation
	// AnnulationFinale : l'annulation ne s'exécute qu'APRÈS le retrait des fichiers (ex. régénérer le magasin de
	// certificats une fois le certificat supprimé) ; sinon elle s'exécute avant, quand les fichiers existent encore.
	AnnulationFinale bool
}

// Plan est la suite des modifications, plus les fichiers que l'activation ne doit JAMAIS changer (INV-02).
type Plan struct {
	Plateforme  string
	Ops         []Op
	Surveillees []string
}

// Nom du commentaire qui marque les règles de l'agent (TDR B.4 : « retirer uniquement les règles portant le
// commentaire SouverainNet »).
const Marque = "SouverainNet"

// ParPlateforme rend le plan de la plateforme goos (« linux », « darwin », « windows »).
func ParPlateforme(goos string, p Params) (Plan, error) {
	if p.Adresse == "" || len(p.Extensions) == 0 {
		return Plan{}, fmt.Errorf("plan : adresse et extensions requises")
	}
	for _, r := range p.Racines {
		if !nomSur(r.Nom) {
			return Plan{}, fmt.Errorf("plan : nom de racine invalide %q", r.Nom)
		}
	}
	switch goos {
	case "linux":
		return planLinux(p), nil
	case "darwin":
		return planMacOS(p), nil
	case "windows":
		return planWindows(p), nil
	}
	return Plan{}, fmt.Errorf("plateforme non prise en charge : %s", goos)
}

func nomSur(s string) bool {
	if s == "" || len(s) > 40 {
		return false
	}
	for _, r := range s {
		if (r < 'a' || r > 'z') && (r < '0' || r > '9') && r != '-' {
			return false
		}
	}
	return true
}

func planLinux(p Params) Plan {
	pl := Plan{Plateforme: "linux", Surveillees: []string{p.Prefixe + "/etc/resolv.conf", p.Prefixe + "/etc/hosts"}}
	if len(p.Racines) > 0 {
		pl.Ops = append(pl.Ops, Op{Desc: "magasin de certificats : sauvegarde du lot", Capturer: p.Prefixe + "/etc/ssl/certs/ca-certificates.crt"})
		for _, r := range p.Racines {
			pl.Ops = append(pl.Ops, Op{
				Desc:    "certificat racine contraint " + r.Nom,
				Fichier: p.Prefixe + "/usr/local/share/ca-certificates/souverainnet-" + r.Nom + ".crt",
				Contenu: r.PEM, Mode: 0o644,
			})
		}
		pl.Ops = append(pl.Ops, Op{
			Desc: "régénération du magasin de certificats", Argv: []string{"update-ca-certificates"},
			Annulation: []string{"update-ca-certificates", "--fresh"}, AnnulationFinale: true, Optionnelle: true,
		})
	}
	pl.Ops = append(pl.Ops, Op{
		Desc: "démarrage du service au boot", Argv: []string{"systemctl", "enable", "--now", "souverain-agent.service"},
		Annulation: []string{"systemctl", "disable", "--now", "souverain-agent.service"},
		DejaFait:   []string{"systemctl", "is-enabled", "--quiet", "souverain-agent.service"}, Optionnelle: true,
	})
	return pl
}

// RoutageLinux rend les commandes de routage de résolution à exécuter AU DÉMARRAGE du service (ExecStartPre) et à
// son arrêt (ExecStopPost) : une interface virtuelle porte les domaines de routage de systemd-resolved, un par
// extension, et n'est jamais route par défaut (INV-02). Rien n'est persistant : l'arrêt du service défait tout.
func RoutageLinux(extensions []string, adresse string) (appliquer, retirer [][]string) {
	domaines := make([]string, len(extensions))
	for i, e := range extensions {
		domaines[i] = "~" + e
	}
	appliquer = [][]string{
		{"ip", "link", "add", "souverain0", "type", "dummy"},
		{"ip", "link", "set", "souverain0", "up"},
		{"resolvectl", "dns", "souverain0", adresse},
		append([]string{"resolvectl", "domain", "souverain0"}, domaines...),
		{"resolvectl", "default-route", "souverain0", "no"},
	}
	retirer = [][]string{
		{"resolvectl", "revert", "souverain0"},
		{"ip", "link", "del", "souverain0"},
	}
	return appliquer, retirer
}

func planMacOS(p Params) Plan {
	if p.Port == 0 {
		p.Port = 53
	}
	pl := Plan{Plateforme: "darwin", Surveillees: []string{p.Prefixe + "/etc/resolv.conf", p.Prefixe + "/etc/hosts"}}
	for _, e := range p.Extensions {
		pl.Ops = append(pl.Ops, Op{
			Desc:    "résolution sélective de ." + e,
			Fichier: p.Prefixe + "/etc/resolver/" + e,
			Contenu: []byte("# " + Marque + " : fichier géré par souverain-agent\nnameserver " + p.Adresse + "\nport " + strconv.Itoa(p.Port) + "\n"),
			Mode:    0o644,
		})
	}
	pl.Ops = append(pl.Ops, Op{
		Desc: "adresse de bouclage de l'agent", Argv: []string{"ifconfig", "lo0", "alias", p.Adresse, "up"},
		Annulation: []string{"ifconfig", "lo0", "-alias", p.Adresse},
	})
	for _, r := range p.Racines {
		f := p.Prefixe + "/usr/local/share/souverain-agent/racine-" + r.Nom + ".pem"
		pl.Ops = append(pl.Ops,
			Op{Desc: "certificat racine contraint " + r.Nom, Fichier: f, Contenu: r.PEM, Mode: 0o644},
			Op{
				Desc: "confiance du trousseau système", Argv: []string{"security", "add-trusted-cert", "-d", "-r", "trustRoot", "-k", "/Library/Keychains/System.keychain", f},
				Annulation: []string{"security", "remove-trusted-cert", "-d", f},
			})
	}
	for _, nom := range []string{"net.souverain.agent.lo", "net.souverain.agent"} {
		pl.Ops = append(pl.Ops, Op{
			Desc: "démon système " + nom, Argv: []string{"launchctl", "bootstrap", "system", "/Library/LaunchDaemons/" + nom + ".plist"},
			Annulation: []string{"launchctl", "bootout", "system/" + nom}, Optionnelle: true,
		})
	}
	return pl
}

// ScriptNRPT rend le script PowerShell qui remplace les règles de l'agent par une règle par extension. Il retire
// d'abord UNIQUEMENT les règles portant le commentaire de l'agent (TDR B.4).
func ScriptNRPT(extensions []string, adresse string) string {
	var b strings.Builder
	b.WriteString(ScriptRetraitNRPT() + "\n")
	for _, e := range extensions {
		fmt.Fprintf(&b, "Add-DnsClientNrptRule -Namespace '.%s' -NameServers '%s' -Comment '%s'\n", e, adresse, Marque)
	}
	return b.String()
}

// ScriptRetraitNRPT retire les seules règles de l'agent.
func ScriptRetraitNRPT() string {
	return "Get-DnsClientNrptRule | Where-Object { $_.Comment -eq '" + Marque + "' } | Remove-DnsClientNrptRule -Force"
}

func empreinteSHA1(pemCert []byte) string {
	b, _ := pem.Decode(pemCert)
	if b == nil {
		return ""
	}
	if _, err := x509.ParseCertificate(b.Bytes); err != nil {
		return ""
	}
	h := sha1.Sum(b.Bytes) //nolint:gosec // identifiant certutil
	return strings.ToUpper(hex.EncodeToString(h[:]))
}

func planWindows(p Params) Plan {
	pl := Plan{Plateforme: "windows", Surveillees: []string{p.Prefixe + `C:\Windows\System32\drivers\etc\hosts`}}
	ps := func(s string) []string {
		return []string{"powershell.exe", "-NoProfile", "-NonInteractive", "-Command", s}
	}
	pl.Ops = append(pl.Ops, Op{
		Desc: "règles NRPT par extension", Argv: ps(ScriptNRPT(p.Extensions, p.Adresse)), Annulation: ps(ScriptRetraitNRPT()),
	})
	for _, r := range p.Racines {
		f := `C:\ProgramData\SouverainNet\racine-` + r.Nom + ".cer"
		h := empreinteSHA1(r.PEM)
		pl.Ops = append(pl.Ops,
			Op{Desc: "certificat racine contraint " + r.Nom, Fichier: p.Prefixe + f, Contenu: r.PEM, Mode: 0o644},
			Op{
				Desc: "magasin de certificats de la machine", Argv: []string{"certutil", "-addstore", "-f", "Root", f},
				Annulation: []string{"certutil", "-delstore", "Root", h}, DejaFait: []string{"certutil", "-verifystore", "Root", h},
			})
	}
	bin := p.Binaire
	pl.Ops = append(pl.Ops, Op{
		Desc:       "tâche de démarrage sans interface (ni icône)",
		Argv:       []string{"schtasks", "/Create", "/TN", "SouverainNet-Agent", "/TR", `"` + bin + `" run`, "/SC", "ONSTART", "/RU", `NT AUTHORITY\LOCAL SERVICE`, "/RL", "LIMITED", "/F"},
		Annulation: []string{"schtasks", "/Delete", "/TN", "SouverainNet-Agent", "/F"},
	})
	pl.Ops = append(pl.Ops, Op{Desc: "démarrage immédiat", Argv: []string{"schtasks", "/Run", "/TN", "SouverainNet-Agent"}, Optionnelle: true})
	return pl
}
