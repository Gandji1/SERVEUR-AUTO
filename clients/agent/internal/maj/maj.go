// Package maj : mises à jour par paquets signés, avec retour arrière et refus des versions révoquées ou plus
// anciennes (CLI-11).
//
// Un paquet de mise à jour est un manifeste JSON signé (clé de mise à jour, distincte de la clé de configuration) qui
// lie une version à l'empreinte SHA-256 de son binaire, par plateforme. Le binaire n'est jamais exécuté avant d'avoir
// été vérifié, puis il passe un auto-test ; au moindre échec, l'état n'a pas changé (retour arrière automatique).
package maj

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"time"

	"souverainnet/clients/agent/internal/fsatomique"
	"souverainnet/clients/agent/internal/signature"
	"souverainnet/clients/agent/internal/version"
)

// Produit est la valeur du champ « produit » du manifeste.
const Produit = "souverain-agent"

// TailleBinaireMax borne un binaire téléchargé (CLI-08 : 20 Mo installés).
const TailleBinaireMax = 16 << 20

// Erreurs de refus : chacune est testée.
var (
	ErrSignature = errors.New("paquet non signé par une clé de mise à jour de confiance")
	ErrSerie     = errors.New("manifeste rejoué ou plus ancien : série non croissante")
	ErrAncienne  = errors.New("version non supérieure à la version installée")
	ErrRevoquee  = errors.New("version révoquée")
	ErrPlateform = errors.New("aucun paquet pour cette plateforme")
	ErrEmpreinte = errors.New("paquet altéré : empreinte différente de celle du manifeste")
	ErrAutoTest  = errors.New("auto-test de la nouvelle version en échec")
	ErrRien      = errors.New("aucune version précédente à rétablir")
)

// Fichier décrit le binaire d'une plateforme.
type Fichier struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Taille int64  `json:"taille"`
}

// Manifeste est le document signé.
type Manifeste struct {
	Version      int                `json:"version"`
	Produit      string             `json:"produit"`
	Serie        uint64             `json:"serie"`
	Emis         string             `json:"emis"`
	VersionAgent string             `json:"version_agent"`
	Plateformes  map[string]Fichier `json:"plateformes"`
	Revoquees    []string           `json:"revoquees"`
}

// LireManifeste décode strictement un manifeste.
func LireManifeste(octets []byte) (*Manifeste, error) {
	var m Manifeste
	if err := json.Unmarshal(octets, &m); err != nil {
		return nil, fmt.Errorf("manifeste : %w", err)
	}
	if m.Version != 1 || m.Produit != Produit || m.Serie < 1 {
		return nil, errors.New("manifeste : version 1, produit et série ≥ 1 attendus")
	}
	if _, err := time.Parse(time.RFC3339, m.Emis); err != nil {
		return nil, errors.New("manifeste : date d'émission invalide")
	}
	if _, err := version.Parse(m.VersionAgent); err != nil {
		return nil, err
	}
	for _, r := range m.Revoquees {
		if _, err := version.Parse(r); err != nil {
			return nil, err
		}
	}
	for nom, f := range m.Plateformes {
		u, err := url.Parse(f.URL)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || len(f.SHA256) != 64 || f.Taille < 1 || f.Taille > TailleBinaireMax {
			return nil, fmt.Errorf("manifeste : plateforme %s : https, empreinte et taille ≤ 16 Mo attendues", nom)
		}
		if _, err := hex.DecodeString(f.SHA256); err != nil {
			return nil, fmt.Errorf("manifeste : plateforme %s : empreinte invalide", nom)
		}
	}
	return &m, nil
}

// Etat est l'état persistant des mises à jour.
type Etat struct {
	Courante   string            `json:"courante"`   // version active posée par une mise à jour ; "" = binaire du paquet
	Precedente string            `json:"precedente"` // version à rétablir ; "" = binaire du paquet
	SerieMax   uint64            `json:"serie_max"`
	Revoquees  []string          `json:"revoquees"`
	Empreintes map[string]string `json:"empreintes"` // version → SHA-256 du binaire posé
	Tentatives int               `json:"tentatives"` // démarrages de la version courante non encore confirmés
}

// TentativesMax : au-delà, la version courante qui n'a jamais confirmé son démarrage est abandonnée.
const TentativesMax = 3

// Magasin range les versions sous Dir/versions/<v>/ et l'état dans Dir/maj.json.
type Magasin struct {
	Dir string
	// Binaire est le nom du fichier exécutable (souverain-agent, souverain-agent.exe).
	Binaire string
}

func (m *Magasin) chemin(v string) string { return filepath.Join(m.Dir, "versions", v, m.Binaire) }

// Chemin rend le chemin du binaire de la version v.
func (m *Magasin) Chemin(v string) string { return m.chemin(v) }

// Etat lit l'état ; absent = état vide.
func (m *Magasin) Etat() (*Etat, error) {
	e := &Etat{Empreintes: map[string]string{}}
	b, err := os.ReadFile(filepath.Join(m.Dir, "maj.json"))
	if errors.Is(err, os.ErrNotExist) {
		return e, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, e); err != nil {
		return nil, fmt.Errorf("état des mises à jour illisible : %w", err)
	}
	if e.Empreintes == nil {
		e.Empreintes = map[string]string{}
	}
	return e, nil
}

func (m *Magasin) enregistrer(e *Etat) error {
	b, err := json.MarshalIndent(e, "", " ")
	if err != nil {
		return err
	}
	return fsatomique.Ecrire(filepath.Join(m.Dir, "maj.json"), b, 0o640)
}

// Verification est le résultat d'un manifeste accepté.
type Verification struct {
	Manifeste *Manifeste
	Fichier   Fichier
	Version   version.V
}

// Verifier applique, dans cet ordre, les refus de CLI-11. courante : version en cours d'exécution ; revoquees :
// versions révoquées par la configuration signée.
func (m *Magasin) Verifier(octets []byte, signatures string, cles []signature.Cle, courante version.V, revoquees []string, plateforme string) (*Verification, error) {
	if _, err := signature.Verifier(octets, signatures, cles); err != nil {
		return nil, ErrSignature
	}
	man, err := LireManifeste(octets)
	if err != nil {
		return nil, err
	}
	e, err := m.Etat()
	if err != nil {
		return nil, err
	}
	if man.Serie <= e.SerieMax {
		return nil, fmt.Errorf("%w (reçue %d, connue %d)", ErrSerie, man.Serie, e.SerieMax)
	}
	v, _ := version.Parse(man.VersionAgent)
	if v.Compare(courante) <= 0 {
		return nil, fmt.Errorf("%w (%s ≤ %s)", ErrAncienne, v, courante)
	}
	tous := slices.Concat(revoquees, e.Revoquees, man.Revoquees)
	if slices.Contains(tous, man.VersionAgent) {
		return nil, fmt.Errorf("%w : %s", ErrRevoquee, man.VersionAgent)
	}
	f, ok := man.Plateformes[plateforme]
	if !ok {
		return nil, fmt.Errorf("%w : %s", ErrPlateform, plateforme)
	}
	return &Verification{Manifeste: man, Fichier: f, Version: v}, nil
}

// AutoTest vérifie un binaire posé : il renvoie une erreur si la nouvelle version ne démarre pas correctement.
type AutoTest func(ctx context.Context, chemin string, attendue string) error

// Appliquer télécharge, vérifie, teste puis active. Aucun état n'est modifié avant la réussite de l'auto-test.
func (m *Magasin) Appliquer(ctx context.Context, v *Verification, client *http.Client, test AutoTest) error {
	vers := v.Manifeste.VersionAgent
	dest := m.chemin(vers)
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	ok := false
	defer func() {
		if !ok {
			_ = os.RemoveAll(filepath.Dir(dest))
		}
	}()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, v.Fichier.URL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "souverain-agent")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("téléchargement : réponse %d", resp.StatusCode)
	}
	corps, err := io.ReadAll(io.LimitReader(resp.Body, v.Fichier.Taille+1))
	if err != nil {
		return err
	}
	h := sha256.Sum256(corps)
	if int64(len(corps)) != v.Fichier.Taille || hex.EncodeToString(h[:]) != v.Fichier.SHA256 {
		return ErrEmpreinte
	}
	// Posé sans droit d'exécution, vérifié, puis rendu exécutable : un binaire non vérifié ne s'exécute pas.
	if err := fsatomique.Ecrire(dest, corps, 0o640); err != nil {
		return err
	}
	if err := os.Chmod(dest, 0o755); err != nil {
		return err
	}
	if err := test(ctx, dest, vers); err != nil {
		return fmt.Errorf("%w : %v", ErrAutoTest, err)
	}
	e, err := m.Etat()
	if err != nil {
		return err
	}
	ancienne := e.Precedente
	e.Precedente, e.Courante = e.Courante, vers
	e.SerieMax, e.Tentatives = v.Manifeste.Serie, 0
	e.Empreintes[vers] = v.Fichier.SHA256
	for _, r := range v.Manifeste.Revoquees {
		if !slices.Contains(e.Revoquees, r) {
			e.Revoquees = append(e.Revoquees, r)
		}
	}
	if err := m.enregistrer(e); err != nil {
		return err
	}
	ok = true
	if ancienne != "" && ancienne != e.Precedente && ancienne != e.Courante {
		_ = os.RemoveAll(filepath.Dir(m.chemin(ancienne))) // seules la courante et la précédente sont gardées
	}
	return nil
}

// RetourArriere rétablit la version précédente (ou le binaire du paquet si elle est vide). La série reste acquise :
// le manifeste de la version abandonnée ne peut pas être rejoué.
func (m *Magasin) RetourArriere(revoquees []string) (string, error) {
	e, err := m.Etat()
	if err != nil {
		return "", err
	}
	if e.Courante == "" {
		return "", ErrRien
	}
	cible := e.Precedente
	if cible != "" && slices.Contains(slices.Concat(revoquees, e.Revoquees), cible) {
		return "", fmt.Errorf("%w : %s", ErrRevoquee, cible)
	}
	abandonnee := e.Courante
	e.Courante, e.Precedente, e.Tentatives = cible, "", 0
	if err := m.enregistrer(e); err != nil {
		return "", err
	}
	_ = os.RemoveAll(filepath.Dir(m.chemin(abandonnee)))
	return cible, nil
}

// Tenter compte un démarrage de la version courante ; si trop de démarrages se sont succédé sans confirmation,
// elle est abandonnée et la précédente rétablie (retour arrière AUTOMATIQUE, CLI-11). Rend true si le retour a eu lieu.
func (m *Magasin) Tenter(revoquees []string) (bool, error) {
	e, err := m.Etat()
	if err != nil || e.Courante == "" {
		return false, err
	}
	if e.Tentatives >= TentativesMax {
		_, err := m.RetourArriere(revoquees)
		return err == nil, err
	}
	e.Tentatives++
	return false, m.enregistrer(e)
}

// Confirmer annonce que la version courante fonctionne : le compteur de tentatives repart de zéro.
func (m *Magasin) Confirmer() error {
	e, err := m.Etat()
	if err != nil || e.Tentatives == 0 {
		return err
	}
	e.Tentatives = 0
	return m.enregistrer(e)
}

// Choisir rend le chemin du binaire à exécuter à la place du binaire du paquet, ou "" pour garder celui du paquet.
// Il écarte une version révoquée, plus ancienne que le paquet, absente ou dont l'empreinte ne correspond plus.
func (m *Magasin) Choisir(paquet version.V, revoquees []string) string {
	e, err := m.Etat()
	if err != nil {
		return ""
	}
	for _, v := range []string{e.Courante, e.Precedente} {
		if v == "" {
			continue
		}
		vv, err := version.Parse(v)
		if err != nil || vv.Compare(paquet) <= 0 || slices.Contains(slices.Concat(revoquees, e.Revoquees), v) {
			continue
		}
		b, err := os.ReadFile(m.chemin(v))
		if err != nil {
			continue
		}
		h := sha256.Sum256(b)
		if hex.EncodeToString(h[:]) == e.Empreintes[v] {
			return m.chemin(v)
		}
	}
	return ""
}

// Telecharger récupère un petit fichier (manifeste, signature) avec une borne de taille.
func Telecharger(ctx context.Context, client *http.Client, u string, max int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "souverain-agent")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("téléchargement : réponse %d", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > max {
		return nil, errors.New("téléchargement : fichier trop grand")
	}
	return b, nil
}
