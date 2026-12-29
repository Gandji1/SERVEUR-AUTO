package config

import (
	"crypto/x509"
	"encoding/pem"
	"errors"
	"net"
	"strings"
)

// LireRacine lit une racine du client et contrôle ses contraintes de noms (E-18 §1) : sans elles, une racine privée
// installée chez l'utilisateur pourrait émettre pour n'importe quel site tiers (INV-02, INV-03). Contrôles :
//   - certificat d'autorité, contrainte de noms CRITIQUE ;
//   - noms DNS permis : uniquement des extensions de la configuration (ou leurs sous-domaines) ;
//   - plages IP exclues : 0.0.0.0/0 et ::/0 ;
//   - courriels et URI fermés par le sous-arbre permis « invalid ».
func LireRacine(donnees []byte, extensions []string) (*x509.Certificate, error) {
	b, rest := pem.Decode(donnees)
	if b == nil || b.Type != "CERTIFICATE" || len(strings.TrimSpace(string(rest))) > 0 {
		return nil, errors.New("un seul certificat PEM attendu")
	}
	c, err := x509.ParseCertificate(b.Bytes)
	if err != nil {
		return nil, err
	}
	if !c.IsCA || !c.BasicConstraintsValid {
		return nil, errors.New("certificat d'autorité attendu")
	}
	if !c.PermittedDNSDomainsCritical {
		return nil, errors.New("contrainte de noms absente ou non critique")
	}
	if len(c.PermittedDNSDomains) == 0 {
		return nil, errors.New("aucun nom DNS permis")
	}
	ext := map[string]bool{}
	for _, e := range extensions {
		ext[e] = true
	}
	for _, d := range c.PermittedDNSDomains {
		d = strings.TrimPrefix(strings.ToLower(d), ".")
		i := strings.LastIndex(d, ".")
		if !ext[d[i+1:]] {
			return nil, errors.New("nom permis hors des extensions de la configuration : " + d)
		}
	}
	var v4, v6 bool
	for _, n := range c.ExcludedIPRanges {
		ones, _ := n.Mask.Size()
		if ones == 0 && n.IP.Equal(net.IPv4zero) && len(n.Mask) == net.IPv4len {
			v4 = true
		}
		if ones == 0 && n.IP.Equal(net.IPv6zero) && len(n.Mask) == net.IPv6len {
			v6 = true
		}
	}
	if !v4 || !v6 {
		return nil, errors.New("plages IP 0.0.0.0/0 et ::/0 non exclues")
	}
	if len(c.PermittedEmailAddresses) != 1 || c.PermittedEmailAddresses[0] != "invalid" ||
		len(c.PermittedURIDomains) != 1 || c.PermittedURIDomains[0] != "invalid" {
		return nil, errors.New("courriels et URI non fermés par le sous-arbre « invalid »")
	}
	return c, nil
}
