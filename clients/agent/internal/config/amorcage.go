package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
)

// AdresseDefaut est l'adresse de bouclage de l'agent (TDR annexe B.4, E-35 : définie dans le contrat du client).
const AdresseDefaut = "127.0.53.1"

// Amorcage est le fichier fourni par le paquet, que l'organisation qui gère l'appareil peut éditer (INV-03).
// Il ne contient aucun secret : des adresses et des réglages.
type Amorcage struct {
	URLConfiguration string `json:"url_configuration"`
	URLMiseAJour     string `json:"url_mise_a_jour,omitempty"`
	// IntervalleHeures : période de l'unique activité périodique (actualisation de la configuration et recherche de
	// mise à jour). CLI-08 : pas plus d'une fois par heure ; borne basse 1, haute 168.
	IntervalleHeures     int    `json:"intervalle_heures,omitempty"`
	MiseAJourAutomatique bool   `json:"mise_a_jour_automatique"`
	Adresse              string `json:"adresse,omitempty"`
	// Port d\'écoute ; 53 par défaut. macOS réserve les ports privilégiés : le paquet macOS emploie un port élevé.
	Port int `json:"port,omitempty"`
}

// IntervalleMinHeures est la borne imposée par CLI-08.
const IntervalleMinHeures = 1

// LireAmorcage lit et valide Conf/amorcage.json.
func LireAmorcage(dossier string) (*Amorcage, error) {
	b, err := os.ReadFile(filepath.Join(dossier, "amorcage.json"))
	if err != nil {
		return nil, err
	}
	return DecoderAmorcage(b)
}

// DecoderAmorcage décode et valide.
func DecoderAmorcage(b []byte) (*Amorcage, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	var a Amorcage
	if err := d.Decode(&a); err != nil {
		return nil, fmt.Errorf("amorçage : %w", err)
	}
	for nom, v := range map[string]string{"url_configuration": a.URLConfiguration, "url_mise_a_jour": a.URLMiseAJour} {
		if v == "" && nom == "url_mise_a_jour" {
			continue
		}
		u, err := url.Parse(v)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
			return nil, fmt.Errorf("amorçage : %s : URL https attendue", nom)
		}
	}
	if a.IntervalleHeures == 0 {
		a.IntervalleHeures = 6
	}
	if a.IntervalleHeures < IntervalleMinHeures || a.IntervalleHeures > 168 {
		return nil, errors.New("amorçage : intervalle_heures entre 1 et 168 (CLI-08 : au plus une activité par heure)")
	}
	if a.Adresse == "" {
		a.Adresse = AdresseDefaut
	}
	if a.Port == 0 {
		a.Port = 53
	}
	if a.Port < 1 || a.Port > 65535 {
		return nil, errors.New("amorçage : port invalide")
	}
	ip, err := netip.ParseAddr(a.Adresse)
	if err != nil || !ip.IsLoopback() {
		return nil, errors.New("amorçage : adresse de bouclage attendue (CLI-14)")
	}
	return &a, nil
}
