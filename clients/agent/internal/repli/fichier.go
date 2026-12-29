package repli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/signature"
)

// FichierAmorcage est le contenu utile du fichier d'amorçage signé que le serveur publie (`/amorcage.json`, CLI-03,
// contrat contracts/src/acces.ts) et qu'on remet hors ligne (QR, clé USB, portail du réseau local : N4).
type FichierAmorcage struct {
	Version  int `json:"version"`
	Serie    uint64
	Domaines []struct {
		Role    string `json:"role"`
		Domaine string `json:"domaine"`
		Bureau  string `json:"bureau"`
		Etat    string `json:"etat"`
	} `json:"domaines"`
}

// UnmarshalJSON : champs inconnus tolérés (le serveur y met des dates, l'état PSL...), champs utiles contrôlés.
func (f *FichierAmorcage) UnmarshalJSON(b []byte) error {
	var brut struct {
		Version  int    `json:"version"`
		Serie    uint64 `json:"serie"`
		Domaines []struct {
			Role    string `json:"role"`
			Domaine string `json:"domaine"`
			Bureau  string `json:"bureau"`
			Etat    string `json:"etat"`
		} `json:"domaines"`
	}
	if err := json.Unmarshal(b, &brut); err != nil {
		return err
	}
	f.Version, f.Serie, f.Domaines = brut.Version, brut.Serie, brut.Domaines
	return nil
}

// Dossier du fichier hors ligne : <données>/hors-ligne/amorcage.json, amorcage.json.sig, amorcage.json.sha256.
const (
	nomFichier = "amorcage.json"
	nomSerie   = "serie-vue"
)

// LireFichierSigne vérifie le fichier d'amorçage d'un dossier et rend les domaines de repli qu'il nomme :
//   - la signature doit venir d'une clé de confiance (celles de la configuration signée) ;
//   - l'empreinte `amorcage.json.sha256`, si elle est présente, doit être celle du fichier (CLI-03) ;
//   - la série ne peut pas reculer par rapport à la plus haute déjà vue (anti-retour en arrière) ;
//   - les domaines ne peuvent pas être sous une extension de l'écosystème ni imbriqués ;
//   - le i-ème domaine d'amorçage actif est associé au i-ème domaine de contenus (principal, puis secours).
//
// `vue` dit si cette série doit être mémorisée : l'appelant l'enregistre après usage réussi (MemoriserSerie).
func LireFichierSigne(dossier string, cles []signature.Cle, extensions map[string]struct{}) ([]config.DomaineRepli, uint64, error) {
	b, err := os.ReadFile(filepath.Join(dossier, nomFichier))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, 0, ErrAucunFichier
		}
		return nil, 0, err
	}
	sig, err := os.ReadFile(filepath.Join(dossier, nomFichier+".sig"))
	if err != nil {
		return nil, 0, fmt.Errorf("signature absente : %w", err)
	}
	if _, err := signature.Verifier(b, string(sig), cles); err != nil {
		return nil, 0, errors.New("signature du fichier d'amorçage invalide")
	}
	if h, err := os.ReadFile(filepath.Join(dossier, nomFichier+".sha256")); err == nil {
		attendu := strings.Fields(string(h))
		somme := sha256.Sum256(b)
		if len(attendu) == 0 || !strings.EqualFold(attendu[0], hex.EncodeToString(somme[:])) {
			return nil, 0, errors.New("empreinte du fichier d'amorçage inattendue")
		}
	}
	var f FichierAmorcage
	if err := json.NewDecoder(bytes.NewReader(b)).Decode(&f); err != nil || f.Version != 1 || f.Serie < 1 {
		return nil, 0, errors.New("fichier d'amorçage illisible")
	}
	if vue := serieVue(dossier); f.Serie < vue {
		return nil, 0, fmt.Errorf("fichier d'amorçage plus ancien que le dernier vu (série %d < %d)", f.Serie, vue)
	}
	var amorcage, contenus, bureaux []string
	for _, d := range f.Domaines {
		if d.Etat == "perdu" {
			continue
		}
		if !reDomaineFichier(d.Domaine) {
			return nil, 0, fmt.Errorf("domaine invalide dans le fichier : %q", d.Domaine)
		}
		if _, sous := extensions[d.Domaine[strings.LastIndex(d.Domaine, ".")+1:]]; sous {
			return nil, 0, fmt.Errorf("domaine sous une extension de l'écosystème : %q", d.Domaine)
		}
		switch d.Role {
		case "amorcage":
			amorcage, bureaux = append(amorcage, d.Domaine), append(bureaux, d.Bureau)
		case "contenus":
			contenus = append([]string{d.Domaine}, contenus...)
		case "contenus_secours":
			contenus = append(contenus, d.Domaine)
		}
	}
	var r []config.DomaineRepli
	for i, a := range amorcage {
		c := a
		if i < len(contenus) {
			c = contenus[i]
		} else if len(contenus) > 0 {
			c = contenus[len(contenus)-1]
		}
		r = append(r, config.DomaineRepli{Amorcage: a, Contenus: c, Bureau: bureaux[i]})
	}
	if len(r) == 0 {
		return nil, 0, errors.New("le fichier d'amorçage ne nomme aucun domaine d'amorçage actif")
	}
	return r, f.Serie, nil
}

func reDomaineFichier(s string) bool {
	return len(s) >= 4 && len(s) <= 253 && config.ValiderDomaine(s) == nil
}

func serieVue(dossier string) uint64 {
	b, err := os.ReadFile(filepath.Join(dossier, nomSerie))
	if err != nil {
		return 0
	}
	var n uint64
	_, _ = fmt.Sscanf(strings.TrimSpace(string(b)), "%d", &n)
	return n
}

// MemoriserSerie enregistre la série utilisée (jamais à la baisse).
func MemoriserSerie(dossier string, serie uint64) error {
	if serie <= serieVue(dossier) {
		return nil
	}
	if err := os.MkdirAll(dossier, 0o750); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dossier, nomSerie), []byte(fmt.Sprintf("%d\n", serie)), 0o640)
}

// DepuisDossier fabrique l'étape (4) de la chaîne : le fichier signé remis dans `dossier`.
func DepuisDossier(dossier string, cles func() ([]signature.Cle, error), extensions map[string]struct{}) func(context.Context) ([]config.DomaineRepli, error) {
	return func(context.Context) ([]config.DomaineRepli, error) {
		k, err := cles()
		if err != nil {
			return nil, err
		}
		ds, serie, err := LireFichierSigne(dossier, k, extensions)
		if err != nil {
			return nil, err
		}
		return ds, MemoriserSerie(dossier, serie)
	}
}
