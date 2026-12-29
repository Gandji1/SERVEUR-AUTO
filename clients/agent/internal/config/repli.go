package config

import (
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
)

// Repli est la section de la configuration signée qui porte la chaîne de repli sous blocage (CLI-21, CLI-28, AUT-16).
// Elle est facultative dans le document (une configuration plus ancienne reste valide) ; les paquets du client la
// EXIGENT (souverain-signer valider-configuration -exiger-repli) : un appareil installé sans repli n'a pas de plan B.
type Repli struct {
	// Passerelles : adresses littérales ip:port des passerelles (aucun nom : un nom bloqué ne se résout pas). Au moins deux.
	Passerelles []string `json:"passerelles"`
	// Domaines : domaines d'amorçage indépendants (deux bureaux d'enregistrement, deux extensions). Au moins deux.
	Domaines []DomaineRepli `json:"domaines"`
	// ECH : liste de configuration ECH (base64), facultative. Si elle est fournie, le nom du serveur est chiffré dans
	// l'établissement TLS (CLI-21) ; sinon la connexion se fait sans ECH et le client le dit.
	ECH string `json:"ech,omitempty"`
}

// DomaineRepli : un domaine d'amorçage et le domaine de contenus qui lui est associé (principal, puis secours).
type DomaineRepli struct {
	Amorcage string `json:"amorcage"`
	Contenus string `json:"contenus"`
	Bureau   string `json:"bureau"`
}

var reDomaine = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

const (
	passerellesMax = 16
	domainesMax    = 8
)

// ErrRepliAbsent : la configuration ne porte pas de repli alors que le paquet l'exige.
var ErrRepliAbsent = errors.New("configuration : section « repli » absente (au moins deux domaines d'amorçage et deux passerelles, CLI-21)")

// ExigerRepli rend une erreur si la section est absente ou n'a pas le minimum de CLI-21.
func (c *Configuration) ExigerRepli() error {
	if c.Repli == nil {
		return ErrRepliAbsent
	}
	return c.Repli.valider(c)
}

func (r *Repli) valider(c *Configuration) error {
	if n := len(r.Passerelles); n < 2 || n > passerellesMax {
		return errors.New("repli : au moins deux adresses de passerelle (CLI-21), seize au plus")
	}
	vues := map[string]bool{}
	for _, p := range r.Passerelles {
		ap, err := netip.ParseAddrPort(p)
		if err != nil || ap.Port() == 0 || ap.Addr().IsUnspecified() {
			return fmt.Errorf("repli : passerelle %q : adresse IP littérale et port attendus (aucune résolution de nom)", p)
		}
		if vues[ap.String()] {
			return fmt.Errorf("repli : passerelle en double : %q", p)
		}
		vues[ap.String()] = true
	}
	if n := len(r.Domaines); n < 2 || n > domainesMax {
		return errors.New("repli : au moins deux domaines d'amorçage indépendants (CLI-21, AUT-16), huit au plus")
	}
	ext := c.EnsembleExtensions()
	tous := map[string]bool{}
	bureaux, extensions := map[string]bool{}, map[string]bool{}
	var noms []string
	for _, d := range r.Domaines {
		for _, n := range []string{d.Amorcage, d.Contenus} {
			if ValiderDomaine(n) != nil {
				return fmt.Errorf("repli : domaine invalide : %q", n)
			}
			if _, sous := ext[n[strings.LastIndex(n, ".")+1:]]; sous {
				return fmt.Errorf("repli : %q est sous une extension de l'écosystème : un domaine d'amorçage vit sous la racine publique", n)
			}
			if tous[n] {
				return fmt.Errorf("repli : domaine en double : %q", n)
			}
			tous[n] = true
			noms = append(noms, n)
		}
		if d.Bureau == "" || len(d.Bureau) > 80 {
			return fmt.Errorf("repli : bureau d'enregistrement de %q requis", d.Amorcage)
		}
		bureaux[d.Bureau] = true
		extensions[d.Amorcage[strings.LastIndex(d.Amorcage, ".")+1:]] = true
	}
	for i := range noms {
		for j := i + 1; j < len(noms); j++ {
			if noms[i] == noms[j] || strings.HasSuffix(noms[i], "."+noms[j]) || strings.HasSuffix(noms[j], "."+noms[i]) {
				return fmt.Errorf("repli : domaines imbriqués : %q et %q", noms[i], noms[j])
			}
		}
	}
	if len(bureaux) < 2 {
		return errors.New("repli : deux bureaux d'enregistrement distincts exigés (AUT-16)")
	}
	if len(extensions) < 2 {
		return errors.New("repli : deux extensions publiques distinctes exigées (AUT-16)")
	}
	// CLI-28 (2) : le DNS chiffré vers nos résolveurs sur le port 443.
	port443 := false
	for _, p := range c.Resolveurs {
		if p.Portee != "mondial" {
			continue
		}
		if u, err := url.Parse(p.URL); err == nil && (u.Port() == "" || u.Port() == "443") {
			port443 = true
		}
	}
	if !port443 {
		return errors.New("repli : au moins un point de résolution « mondial » sur le port 443 exigé (CLI-28)")
	}
	return nil
}

// ValiderDomaine rend une erreur si s n'est pas un nom de domaine public (grammaire du contrat d'accès).
func ValiderDomaine(s string) error {
	if len(s) < 4 || len(s) > 253 || !reDomaine.MatchString(s) {
		return fmt.Errorf("domaine invalide : %q", s)
	}
	return nil
}
