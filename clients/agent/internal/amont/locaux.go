package amont

import (
	"bufio"
	"net"
	"net/netip"
	"os"
	"strings"
)

// decouverteSysteme complète la lecture de resolv.conf là où ce fichier n'existe pas (Windows).
var decouverteSysteme func() []string

// ResolveursLocaux rend les résolveurs du réseau local de l'appareil, tels que l'agent les trouve SANS les
// modifier : fichiers resolv.conf (résolveurs amont de systemd-resolved d'abord). Les adresses de bouclage (dont la
// nôtre et le relais de systemd-resolved) sont écartées. Au plus trois (CLI-15, INV-08, DNS-14).
// Sous Windows, la liste vient de la commande système (voir resolveurs_windows.go) ; sous macOS, de resolv.conf.
func ResolveursLocaux(fichiers ...string) []string {
	if len(fichiers) == 0 {
		fichiers = []string{"/run/systemd/resolve/resolv.conf", "/etc/resolv.conf"}
	}
	var r []string
	vus := map[string]bool{}
	for _, f := range fichiers {
		fh, err := os.Open(f)
		if err != nil {
			continue
		}
		sc := bufio.NewScanner(fh)
		for sc.Scan() {
			champs := strings.Fields(sc.Text())
			if len(champs) < 2 || champs[0] != "nameserver" {
				continue
			}
			a, err := netip.ParseAddr(strings.SplitN(champs[1], "%", 2)[0])
			if err != nil || a.IsLoopback() || a.IsUnspecified() || vus[a.String()] {
				continue
			}
			vus[a.String()] = true
			r = append(r, net.JoinHostPort(a.String(), "53"))
		}
		_ = fh.Close()
		if len(r) > 0 {
			break // le premier fichier qui donne des résolveurs fait foi
		}
	}
	if len(r) == 0 && decouverteSysteme != nil {
		r = decouverteSysteme()
	}
	if len(r) > 3 {
		r = r[:3]
	}
	return r
}
