// Package administre : le niveau N3 (TDR §14.7, CLI-19, CLI-26) : déploiement sur un parc d'appareils que
// l'organisation administre elle-même.
//
// L'installation totalement silencieuse est refusée par conception (CLI-19, INV-03) : seul un appareil qui porte la
// DÉCISION SIGNÉE d'une organisation consentante peut s'activer sans question. Cette décision est un fichier
// (`administre.json` et sa signature) que le MOA signe, sur son poste de signature, après l'accord écrit de
// l'organisation ; l'appareil la vérifie avec les clés de confiance du paquet. Un visiteur, qui n'en a pas, ne peut
// pas s'en fabriquer une : sans elle, l'agent demande toujours un accord visible. Le paquet porte une désinstallation
// complète et un journal local (CLI-26) ; il n'est jamais proposé à un visiteur.
package administre

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"souverainnet/clients/agent/internal/signature"
)

// Decision est la décision d'une organisation.
type Decision struct {
	Version      int    `json:"version"`
	Organisation string `json:"organisation"`
	Emis         string `json:"emis"`
	// ConsentementOrganisation : l'organisation, propriétaire de ces appareils, consent à l'activation sans question.
	ConsentementOrganisation bool `json:"consentement_organisation"`
}

// Noms de fichiers dans le dossier de configuration du paquet.
const NomFichier = "administre.json"

var (
	// ErrAbsente : appareil ordinaire (pas de paquet N3).
	ErrAbsente = errors.New("appareil non administré : aucune décision d'organisation")
	// ErrInvalide : un fichier est présent mais ne s'authentifie pas : il est refusé, jamais cru.
	ErrInvalide = errors.New("décision d'organisation invalide : signature, forme ou consentement refusé")

	reOrganisation = regexp.MustCompile(`^[\p{L}\p{N} ._'’()-]{2,80}$`)
)

// Lire lit et vérifie la décision. Sans fichier : ErrAbsente. Avec un fichier douteux : ErrInvalide.
func Lire(conf string, cles []signature.Cle) (*Decision, error) {
	b, err := os.ReadFile(filepath.Join(conf, NomFichier))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrAbsente
		}
		return nil, err
	}
	sig, err := os.ReadFile(filepath.Join(conf, NomFichier+".sig"))
	if err != nil {
		return nil, ErrInvalide
	}
	if _, err := signature.Verifier(b, string(sig), cles); err != nil {
		return nil, ErrInvalide
	}
	return Decoder(b)
}

// Decoder valide la forme (champs inconnus refusés) sans vérifier la signature : voir Lire.
func Decoder(b []byte) (*Decision, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	var x Decision
	if err := d.Decode(&x); err != nil {
		return nil, ErrInvalide
	}
	if x.Version != 1 || !reOrganisation.MatchString(x.Organisation) || !x.ConsentementOrganisation {
		return nil, ErrInvalide
	}
	if _, err := time.Parse(time.RFC3339, x.Emis); err != nil {
		return nil, ErrInvalide
	}
	return &x, nil
}

// Journal : le journal local du paquet N3 (CLI-26). Il consigne QUOI et QUAND, jamais un nom résolu ni une adresse
// de client (CLI-13). Il reste sur l'appareil ; rien n'en part.
type Journal struct {
	Chemin string
	Heure  func() time.Time
}

// Ajouter écrit une ligne JSON. Les événements possibles sont une liste fermée.
func (j Journal) Ajouter(evenement, organisation, resultat string) error {
	switch evenement {
	case "installation", "activation", "activation_refusee", "desactivation", "desinstallation":
	default:
		return fmt.Errorf("événement de journal inconnu : %q", evenement)
	}
	h := time.Now
	if j.Heure != nil {
		h = j.Heure
	}
	l, err := json.Marshal(map[string]string{
		"t": h().UTC().Format(time.RFC3339), "evenement": evenement, "organisation": organisation, "resultat": resultat,
	})
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(j.Chemin), 0o750); err != nil {
		return err
	}
	f, err := os.OpenFile(j.Chemin, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o640)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	_, err = f.Write(append(l, '\n'))
	return err
}
