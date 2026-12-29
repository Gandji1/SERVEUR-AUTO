// Package repli : la chaîne de repli du client sous blocage local des noms (CLI-28, CLI-21, AUT-16, INV-02).
//
// Lorsqu'un résolveur local refuse les noms hors de la racine de l'ICANN, le client emploie DANS CET ORDRE :
//
//	(1) le relais de la passerelle sous le domaine public d'amorçage (N0) ;
//	(2) le DNS chiffré vers nos résolveurs, sur le port 443 ;
//	(3) le second domaine d'amorçage (AUT-16) ;
//	(4) la distribution hors ligne (N4) : un fichier signé transmis localement.
//
// Aucune technique de dissimulation du trafic n'est employée (JUR-11) : connexions TLS ordinaires, adresses de
// passerelle littérales (un nom bloqué ne se résout pas), chiffrement du nom de serveur (ECH) seulement si la
// configuration signée en fournit la liste. Un blocage déterminé ne peut pas être garanti contourné (CLI-21).
// Rien n'est installé ni modifié ici : le paquet ne sait qu'observer et rendre une adresse (INV-03, CLI-19).
package repli

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"

	"souverainnet/clients/agent/internal/config"
)

// Etape est une étape de la chaîne.
type Etape string

const (
	Relais        Etape = "relais_passerelle"       // (1) CLI-28
	DNSChiffre443 Etape = "dns_chiffre_443"         // (2)
	SecondDomaine Etape = "second_domaine"          // (3)
	HorsLigne     Etape = "distribution_hors_ligne" // (4)
)

// Ordre est l'ordre EXACT de CLI-28.
var Ordre = [...]Etape{Relais, DNSChiffre443, SecondDomaine, HorsLigne}

// Essai est une tentative observée (journal de la chaîne, jamais envoyé nulle part : CLI-13).
type Essai struct {
	Etape   Etape  `json:"etape"`
	Cible   string `json:"cible"`
	Succes  bool   `json:"succes"`
	Detail  string `json:"detail,omitempty"`
	AvecECH bool   `json:"ech,omitempty"`
}

// Resultat : l'étape qui a réussi et ce qu'elle donne. URL : adresse à ouvrir (relais) ; Adresses : résolution (DNS).
type Resultat struct {
	Etape    Etape        `json:"etape"`
	URL      string       `json:"url,omitempty"`
	Adresses []netip.Addr `json:"adresses,omitempty"`
	Essais   []Essai      `json:"essais"`
}

// ErrBloque : aucune étape n'a réussi. La chaîne ne promet aucun contournement absolu (CLI-21, CLI-28).
var ErrBloque = errors.New("toutes les étapes de repli ont échoué : blocage déterminé, distribution hors ligne requise (CLI-21)")

// Chaine exécute les quatre étapes. Les dépendances réseau sont des champs : les essais les observent.
type Chaine struct {
	Plan    *config.Repli
	Racines *x509.CertPool // confiance TLS (système + racines contraintes) ; nil : système
	// Resoudre : DNS chiffré vers les points « mondial » sur le port 443 (étape 2).
	Resoudre func(ctx context.Context, nom string) ([]netip.Addr, error)
	// ChargerHorsLigne : domaines issus du fichier signé local (étape 4) ; ErrAucunFichier s'il n'y en a pas.
	ChargerHorsLigne func(ctx context.Context) ([]config.DomaineRepli, error)
	// Sonde remplace la sonde HTTPS (essais) ; nil : sonde réelle par adresse littérale.
	Sonde func(ctx context.Context, d config.DomaineRepli, passerelle string, avecECH bool) error
	// Delai par adresse de passerelle.
	Delai time.Duration
}

// ErrAucunFichier : aucun fichier d'amorçage signé n'a été remis à cet appareil.
var ErrAucunFichier = errors.New("aucun fichier d'amorçage signé remis à cet appareil")

func (c *Chaine) delai() time.Duration {
	if c.Delai > 0 {
		return c.Delai
	}
	return 4 * time.Second
}

// Atteindre cherche comment atteindre le site `nom` quand les noms sont bloqués. Il rend la première étape qui
// réussit, dans l'ordre de CLI-28 ; chaque tentative est consignée dans Essais.
func (c *Chaine) Atteindre(ctx context.Context, nom string) (*Resultat, error) {
	if c.Plan == nil || len(c.Plan.Domaines) == 0 {
		return nil, config.ErrRepliAbsent
	}
	if !nomValide(nom) {
		return nil, fmt.Errorf("nom refusé : %q", nom)
	}
	res := &Resultat{}
	fin := func(e Etape, url string, ad []netip.Addr) (*Resultat, error) {
		res.Etape, res.URL, res.Adresses = e, url, ad
		return res, nil
	}
	// (1) relais de la passerelle sous le domaine d'amorçage principal.
	if u, ok := c.relais(ctx, Relais, c.Plan.Domaines[0], nom, res); ok {
		return fin(Relais, u, nil)
	}
	// (2) DNS chiffré, port 443.
	if c.Resoudre != nil {
		ad, err := c.Resoudre(ctx, nom)
		e := Essai{Etape: DNSChiffre443, Cible: "points de résolution :443", Succes: err == nil && len(ad) > 0}
		if err != nil {
			e.Detail = err.Error()
		}
		res.Essais = append(res.Essais, e)
		if e.Succes {
			return fin(DNSChiffre443, "", ad)
		}
	} else {
		res.Essais = append(res.Essais, Essai{Etape: DNSChiffre443, Cible: "points de résolution :443", Detail: "aucun résolveur configuré"})
	}
	if ctx.Err() != nil {
		return res, ctx.Err()
	}
	// (3) second domaine d'amorçage (puis les suivants, s'il y en a).
	for _, d := range c.Plan.Domaines[1:] {
		if u, ok := c.relais(ctx, SecondDomaine, d, nom, res); ok {
			return fin(SecondDomaine, u, nil)
		}
	}
	// (4) distribution hors ligne : le fichier signé remis localement peut nommer d'autres domaines.
	if c.ChargerHorsLigne != nil {
		ds, err := c.ChargerHorsLigne(ctx)
		if err != nil {
			res.Essais = append(res.Essais, Essai{Etape: HorsLigne, Cible: "fichier d'amorçage signé", Detail: err.Error()})
		} else {
			connus := map[string]bool{}
			for _, d := range c.Plan.Domaines {
				connus[d.Amorcage] = true
			}
			nouveau := false
			for _, d := range ds {
				if connus[d.Amorcage] {
					continue
				}
				nouveau = true
				if u, ok := c.relais(ctx, HorsLigne, d, nom, res); ok {
					return fin(HorsLigne, u, nil)
				}
			}
			if !nouveau {
				res.Essais = append(res.Essais, Essai{Etape: HorsLigne, Cible: "fichier d'amorçage signé", Detail: "aucun domaine nouveau"})
			}
		}
	}
	return res, ErrBloque
}

// relais essaie chaque adresse de passerelle pour un domaine ; avec ECH d'abord s'il est configuré, puis sans.
func (c *Chaine) relais(ctx context.Context, e Etape, d config.DomaineRepli, nom string, res *Resultat) (string, bool) {
	for _, p := range c.Plan.Passerelles {
		for _, ech := range c.variantesECH() {
			sctx, annuler := context.WithTimeout(ctx, c.delai())
			var err error
			if c.Sonde != nil {
				err = c.Sonde(sctx, d, p, ech)
			} else {
				err = c.sonder(sctx, d, p, ech)
			}
			annuler()
			es := Essai{Etape: e, Cible: d.Amorcage + " via " + p, Succes: err == nil, AvecECH: ech}
			if err != nil {
				es.Detail = err.Error()
			}
			res.Essais = append(res.Essais, es)
			if err == nil {
				return "https://" + hoteAcces(d.Amorcage) + "/ouvrir/" + nom, true
			}
			if ctx.Err() != nil {
				return "", false
			}
		}
	}
	return "", false
}

func (c *Chaine) variantesECH() []bool {
	if c.Plan.ECH != "" {
		return []bool{true, false}
	}
	return []bool{false}
}

// hoteAcces : TDR §14.1, `acces.<domaine>`.
func hoteAcces(domaine string) string { return "acces." + domaine }

// hoteSonde : `sonde.c.<domaine de contenus>` (E-01 : hôte réservé, 204 sans corps).
func hoteSonde(contenus string) string { return "sonde.c." + contenus }

// nomValide : un nom d'extension, sans caractère qui puisse sortir du chemin (CLI-05 : aucune redirection ouverte).
func nomValide(nom string) bool {
	if len(nom) < 3 || len(nom) > 253 || !strings.Contains(nom, ".") {
		return false
	}
	for _, r := range nom {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-' || r == '.') {
			return false
		}
	}
	return !strings.HasPrefix(nom, ".") && !strings.HasSuffix(nom, ".") && !strings.Contains(nom, "..")
}

// configTLS : TLS ordinaire, nom de serveur = hôte demandé ; ECH seulement si demandé et configuré.
func (c *Chaine) configTLS(hote string, avecECH bool) (*tls.Config, error) {
	cfg := &tls.Config{ServerName: hote, MinVersion: tls.VersionTLS12, RootCAs: c.Racines}
	if avecECH {
		liste, err := base64.StdEncoding.DecodeString(c.Plan.ECH)
		if err != nil {
			return nil, errors.New("liste ECH illisible")
		}
		cfg.EncryptedClientHelloConfigList = liste
	}
	return cfg, nil
}

// sonder : atteint, par l'adresse littérale de la passerelle, l'hôte d'amorçage ET la sonde de contenus du domaine.
func (c *Chaine) sonder(ctx context.Context, d config.DomaineRepli, passerelle string, avecECH bool) error {
	for _, cible := range []struct {
		hote, chemin string
		statut       int
	}{
		{hoteAcces(d.Amorcage), "/amorcage.json.sha256", http.StatusOK},
		{hoteSonde(d.Contenus), "/", http.StatusNoContent},
	} {
		if err := c.requete(ctx, cible.hote, cible.chemin, passerelle, avecECH, cible.statut); err != nil {
			return err
		}
	}
	return nil
}

func (c *Chaine) requete(ctx context.Context, hote, chemin, passerelle string, avecECH bool, attendu int) error {
	tc, err := c.configTLS(hote, avecECH)
	if err != nil {
		return err
	}
	dial := &net.Dialer{Timeout: c.delai()}
	cl := &http.Client{
		Transport: &http.Transport{
			Proxy: nil,
			// L'adresse est celle de la passerelle (littérale), jamais le résultat d'une résolution de nom.
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return dial.DialContext(ctx, "tcp", passerelle)
			},
			TLSClientConfig:       tc,
			TLSHandshakeTimeout:   c.delai(),
			ResponseHeaderTimeout: c.delai(),
			DisableKeepAlives:     true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	defer cl.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://"+hote+chemin, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "souverain-agent") // ni version ni identifiant (CLI-13)
	rep, err := cl.Do(req)
	if err != nil {
		return err
	}
	_ = rep.Body.Close()
	if rep.StatusCode != attendu {
		return fmt.Errorf("%s : réponse %d (attendu %d)", hote, rep.StatusCode, attendu)
	}
	return nil
}
