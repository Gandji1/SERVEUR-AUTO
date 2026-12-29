// Package config : la configuration signée du client (CLI-06, CLI-12, INV-02).
//
// Le document est un JSON strict. Il est la SEULE source de ce que l'agent résout : aucune extension n'est codée en
// dur (DNS-01, E-12, E-13). Une extension retirée du document n'est plus résolue dès le rechargement.
package config

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"regexp"
	"strings"
	"time"

	"souverainnet/clients/agent/internal/signature"
	"souverainnet/clients/agent/internal/version"
)

// PortSondeDefaut : port de la sonde d'activité sur l'adresse de bouclage de l'agent (CLI-17).
const PortSondeDefaut = 47053

// Configuration est le contenu signé. Les champs inconnus sont refusés.
type Configuration struct {
	Version           int         `json:"version"`
	Serie             uint64      `json:"serie"`
	Emis              string      `json:"emis"`
	Extensions        []string    `json:"extensions"`
	Resolveurs        []Point     `json:"resolveurs"`
	Racines           []string    `json:"racines"`
	ClesConfiguration []string    `json:"cles_configuration"`
	ClesMiseAJour     []string    `json:"cles_mise_a_jour"`
	Revocations       Revocations `json:"revocations"`
	Sonde             Sonde       `json:"sonde"`
	Repli             *Repli      `json:"repli,omitempty"`
}

// Point est un point de résolution (CLI-12). Portee : « mondial » (joint par Internet) ou « local » (réseau local,
// îlot : INV-08, CLI-15).
type Point struct {
	ID      string   `json:"id"`
	URL     string   `json:"url"`
	Portee  string   `json:"portee"`
	SPKI256 []string `json:"spki_sha256,omitempty"`
}

// Revocations : versions du client, certificats intermédiaires et clés de nœuds révoqués (E-18 §2).
type Revocations struct {
	Versions        []string `json:"versions"`
	VersionMinimale string   `json:"version_minimale,omitempty"`
	Intermediaires  []string `json:"intermediaires"`
	ClesNoeuds      []string `json:"cles_noeuds"`
}

// Sonde : origines autorisées à interroger la sonde d'activité (E-35 : réponse réservée à l'origine d'amorçage).
type Sonde struct {
	Origines []string `json:"origines"`
	Port     int      `json:"port,omitempty"`
}

var (
	reEtiquette = regexp.MustCompile(`^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$`)
	reID        = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,62}$`)
	reHex64     = regexp.MustCompile(`^[0-9a-f]{64}$`)
	reSerie     = regexp.MustCompile(`^[0-9a-f]{1,64}$`)
)

const (
	extensionsMax = 1000
	pointsMax     = 32
	racinesMax    = 8
)

// Lire décode et valide un document. Elle ne vérifie PAS la signature : voir magasin.
func Lire(octets []byte) (*Configuration, error) {
	d := json.NewDecoder(bytes.NewReader(octets))
	d.DisallowUnknownFields()
	var c Configuration
	if err := d.Decode(&c); err != nil {
		return nil, fmt.Errorf("configuration : %w", err)
	}
	if _, err := d.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("configuration : données après le document")
	}
	if err := c.Valider(); err != nil {
		return nil, err
	}
	return &c, nil
}

// ValiderExtension rend une erreur si s n'est pas une étiquette d'extension valide (pas de « -- », E-21).
func ValiderExtension(s string) error {
	if !reEtiquette.MatchString(s) || strings.Contains(s, "--") {
		return fmt.Errorf("extension invalide : %q", s)
	}
	return nil
}

// Valider contrôle chaque champ. Un document invalide n'est jamais appliqué à moitié.
func (c *Configuration) Valider() error {
	if c.Version != 1 {
		return errors.New("configuration : version 1 attendue")
	}
	if c.Serie < 1 {
		return errors.New("configuration : série ≥ 1 attendue")
	}
	if _, err := time.Parse(time.RFC3339, c.Emis); err != nil {
		return errors.New("configuration : date d'émission RFC 3339 attendue")
	}
	if n := len(c.Extensions); n < 1 || n > extensionsMax {
		return errors.New("configuration : 1 à 1000 extensions attendues")
	}
	vues := map[string]bool{}
	for _, e := range c.Extensions {
		if err := ValiderExtension(e); err != nil {
			return err
		}
		if vues[e] {
			return fmt.Errorf("configuration : extension en double : %q", e)
		}
		vues[e] = true
	}
	if n := len(c.Resolveurs); n < 1 || n > pointsMax {
		return errors.New("configuration : 1 à 32 points de résolution attendus")
	}
	ids := map[string]bool{}
	for _, p := range c.Resolveurs {
		if err := p.valider(); err != nil {
			return err
		}
		if ids[p.ID] {
			return fmt.Errorf("configuration : point en double : %q", p.ID)
		}
		ids[p.ID] = true
	}
	if len(c.Racines) > racinesMax {
		return errors.New("configuration : trop de racines")
	}
	for i, r := range c.Racines {
		if _, err := LireRacine([]byte(r), c.Extensions); err != nil {
			return fmt.Errorf("configuration : racine %d : %w", i, err)
		}
	}
	if err := validerCles("cles_configuration", c.ClesConfiguration); err != nil {
		return err
	}
	if err := validerCles("cles_mise_a_jour", c.ClesMiseAJour); err != nil {
		return err
	}
	for _, v := range c.Revocations.Versions {
		if _, err := version.Parse(v); err != nil {
			return fmt.Errorf("configuration : version révoquée : %w", err)
		}
	}
	if m := c.Revocations.VersionMinimale; m != "" {
		if _, err := version.Parse(m); err != nil {
			return fmt.Errorf("configuration : version minimale : %w", err)
		}
	}
	for _, s := range append(append([]string{}, c.Revocations.Intermediaires...), c.Revocations.ClesNoeuds...) {
		if !reSerie.MatchString(s) {
			return fmt.Errorf("configuration : identifiant de révocation invalide : %q", s)
		}
	}
	if c.Repli != nil {
		if err := c.Repli.valider(c); err != nil {
			return err
		}
	}
	return c.Sonde.valider()
}

func (p Point) valider() error {
	if !reID.MatchString(p.ID) {
		return fmt.Errorf("point : identifiant invalide : %q", p.ID)
	}
	if p.Portee != "mondial" && p.Portee != "local" {
		return fmt.Errorf("point %s : portée « mondial » ou « local » attendue", p.ID)
	}
	u, err := url.Parse(p.URL)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" || u.RawQuery != "" {
		return fmt.Errorf("point %s : URL https sans identifiants, requête ni fragment attendue", p.ID)
	}
	for _, s := range p.SPKI256 {
		if !reHex64.MatchString(s) {
			return fmt.Errorf("point %s : empreinte de clé invalide", p.ID)
		}
	}
	return nil
}

func (s Sonde) valider() error {
	if len(s.Origines) > 8 {
		return errors.New("sonde : trop d'origines")
	}
	for _, o := range s.Origines {
		u, err := url.Parse(o)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.Path != "" || u.User != nil ||
			u.RawQuery != "" || u.Fragment != "" || strings.HasSuffix(o, "/") {
			return fmt.Errorf("sonde : origine https:// hôte[:port] attendue : %q", o)
		}
	}
	if s.Port != 0 && (s.Port < 1024 || s.Port > 65535) {
		return errors.New("sonde : port entre 1024 et 65535 attendu")
	}
	return nil
}

func validerCles(nom string, pems []string) error {
	if len(pems) < 1 || len(pems) > 8 {
		return fmt.Errorf("configuration : %s : 1 à 8 clés attendues", nom)
	}
	for _, p := range pems {
		k, err := signature.LireCles([]byte(p))
		if err != nil || len(k) != 1 {
			return fmt.Errorf("configuration : %s : une clé publique par élément attendue", nom)
		}
	}
	return nil
}

// PortSonde rend le port de la sonde.
func (c *Configuration) PortSonde() int {
	if c.Sonde.Port != 0 {
		return c.Sonde.Port
	}
	return PortSondeDefaut
}

// EnsembleExtensions rend l'ensemble des extensions résolues.
func (c *Configuration) EnsembleExtensions() map[string]struct{} {
	m := make(map[string]struct{}, len(c.Extensions))
	for _, e := range c.Extensions {
		m[e] = struct{}{}
	}
	return m
}

// Cles rend les clés de configuration (celles de confiance après ce document).
func (c *Configuration) Cles() ([]signature.Cle, error) { return clesDe(c.ClesConfiguration) }

// ClesMAJ rend les clés de mise à jour.
func (c *Configuration) ClesMAJ() ([]signature.Cle, error) { return clesDe(c.ClesMiseAJour) }

func clesDe(pems []string) ([]signature.Cle, error) {
	var r []signature.Cle
	for _, p := range pems {
		k, err := signature.LireCles([]byte(p))
		if err != nil {
			return nil, err
		}
		r = append(r, k...)
	}
	return r, nil
}

// VersionRevoquee dit si v est révoquée ou inférieure à la version minimale.
func (c *Configuration) VersionRevoquee(v version.V) bool {
	for _, s := range c.Revocations.Versions {
		if r, err := version.Parse(s); err == nil && r == v {
			return true
		}
	}
	if m, err := version.Parse(c.Revocations.VersionMinimale); err == nil && v.Compare(m) < 0 {
		return true
	}
	return false
}

// Empreinte rend l'empreinte hexadécimale d'un contenu (pour les consignations).
func Empreinte(h [32]byte) string { return hex.EncodeToString(h[:]) }
