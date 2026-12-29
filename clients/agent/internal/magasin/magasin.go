// Package magasin : cache de la configuration signée sur disque, acceptation d'une nouvelle configuration et
// rotation de clé (CLI-12). Le cache sert l'agent hors connexion (INV-08) ; il est toujours revérifié au chargement.
package magasin

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/fsatomique"
	"souverainnet/clients/agent/internal/signature"
)

// Erreurs distinctes : les tests et le journal (sans nom résolu) s'appuient dessus.
var (
	ErrRetour    = errors.New("configuration plus ancienne ou rejouée : série non croissante")
	ErrSignature = errors.New("configuration non signée par une clé de confiance")
	ErrAbsente   = errors.New("aucune configuration signée disponible")
)

// Magasin lit et écrit sous deux dossiers : Conf (fourni par le paquet, lecture seule) et Donnees (cache de l'agent).
type Magasin struct {
	Conf    string // amorcage : cles-configuration.pem, configuration-initiale.json(.sig)
	Donnees string // cache.json
}

// Cache est le fichier de cache : octets exacts signés, signatures, empreinte.
type Cache struct {
	Configuration []byte `json:"configuration"`
	Signatures    string `json:"signatures"`
}

func (m *Magasin) cheminCache() string { return filepath.Join(m.Donnees, "configuration.json") }

// ClesAmorcage lit les clés fournies par le paquet (premier point de confiance).
func (m *Magasin) ClesAmorcage() ([]signature.Cle, error) {
	b, err := os.ReadFile(filepath.Join(m.Conf, "cles-configuration.pem"))
	if err != nil {
		return nil, fmt.Errorf("clés d'amorçage : %w", err)
	}
	return signature.LireCles(b)
}

// Charger rend la configuration courante : le cache s'il est valide, sinon la configuration initiale du paquet.
// Le cache est revérifié (signature par les clés qu'il déclare, validité du document) : une altération du disque ne
// produit jamais une configuration acceptée. La configuration initiale n'est reprise que si elle n'est pas plus
// ancienne que le cache perdu : sans cache, rien n'est connu et elle est acceptée.
func (m *Magasin) Charger() (*config.Configuration, []byte, error) {
	if b, err := os.ReadFile(m.cheminCache()); err == nil {
		if c, octets, err := m.verifierCache(b); err == nil {
			return c, octets, nil
		}
	}
	octets, err := os.ReadFile(filepath.Join(m.Conf, "configuration-initiale.json"))
	if err != nil {
		return nil, nil, ErrAbsente
	}
	sig, err := os.ReadFile(filepath.Join(m.Conf, "configuration-initiale.json.sig"))
	if err != nil {
		return nil, nil, ErrAbsente
	}
	cles, err := m.ClesAmorcage()
	if err != nil {
		return nil, nil, err
	}
	if _, err := signature.Verifier(octets, string(sig), cles); err != nil {
		return nil, nil, ErrSignature
	}
	c, err := config.Lire(octets)
	if err != nil {
		return nil, nil, err
	}
	return c, octets, nil
}

func (m *Magasin) verifierCache(b []byte) (*config.Configuration, []byte, error) {
	var ca Cache
	if err := json.Unmarshal(b, &ca); err != nil {
		return nil, nil, err
	}
	c, err := config.Lire(ca.Configuration)
	if err != nil {
		return nil, nil, err
	}
	declarees, err := c.Cles()
	if err != nil {
		return nil, nil, err
	}
	amorcage, _ := m.ClesAmorcage()
	if _, err := signature.Verifier(ca.Configuration, ca.Signatures, append(declarees, amorcage...)); err != nil {
		return nil, nil, ErrSignature
	}
	return c, ca.Configuration, nil
}

// Accepter vérifie une configuration reçue et la met en cache. Règles (CLI-12, DNS-01) :
//  1. signée par une clé de confiance : celles de la configuration COURANTE (rotation : l'ancienne reste valable
//     jusqu'à ce qu'une configuration signée la retire) ;
//  2. série strictement supérieure à celle du cache (aucun retour en arrière, réserve ouverte de DNS-01) ;
//  3. le document est valide en entier (racines contraintes aux extensions déclarées).
//
// La même configuration reçue deux fois est sans effet (idempotence).
func (m *Magasin) Accepter(contenu []byte, signatures string) (*config.Configuration, error) {
	courante, _, errCourante := m.Charger()
	var confiance []signature.Cle
	if errCourante == nil {
		var err error
		if confiance, err = courante.Cles(); err != nil {
			return nil, err
		}
	} else {
		var err error
		if confiance, err = m.ClesAmorcage(); err != nil {
			return nil, err
		}
	}
	if _, err := signature.Verifier(contenu, signatures, confiance); err != nil {
		return nil, ErrSignature
	}
	nouvelle, err := config.Lire(contenu)
	if err != nil {
		return nil, err
	}
	if errCourante == nil {
		_, octetsCourants, _ := m.Charger()
		if sha256.Sum256(octetsCourants) == sha256.Sum256(contenu) {
			return courante, nil
		}
		if nouvelle.Serie <= courante.Serie {
			return nil, fmt.Errorf("%w (reçue %d, courante %d)", ErrRetour, nouvelle.Serie, courante.Serie)
		}
	}
	b, err := json.Marshal(Cache{Configuration: contenu, Signatures: signatures})
	if err != nil {
		return nil, err
	}
	if err := fsatomique.Ecrire(m.cheminCache(), b, 0o640); err != nil {
		return nil, err
	}
	return nouvelle, nil
}

// Supprimer retire le cache (désinstallation).
func (m *Magasin) Supprimer() error {
	err := os.Remove(m.cheminCache())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// MemeOctets dit si deux contenus sont identiques.
func MemeOctets(a, b []byte) bool { return bytes.Equal(a, b) }
