package systeme

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"souverainnet/clients/agent/internal/fsatomique"
)

// ErrInactif : rien n'a été activé (aucun journal).
var ErrInactif = errors.New("aucune activation à défaire")

// Executeur lance une commande. err ≠ nil : la commande n'a pas pu être lancée (absente) ; sinon code de sortie.
type Executeur interface {
	Lancer(ctx context.Context, argv []string) (code int, sortie string, err error)
}

// Systeme lance les vraies commandes, avec un environnement minimal (aucune variable héritée, aucun mandataire).
type Systeme struct{}

func (Systeme) Lancer(ctx context.Context, argv []string) (int, string, error) {
	c := exec.CommandContext(ctx, argv[0], argv[1:]...)
	c.Env = []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/sbin:/usr/local/bin", "LC_ALL=C"}
	if os.PathSeparator == '\\' {
		c.Env = os.Environ()
	}
	out, err := c.CombinedOutput()
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode(), string(out), nil
	}
	return 0, string(out), err
}

// FichierAvant est l'état d'un fichier avant la première modification.
type FichierAvant struct {
	Chemin   string `json:"chemin"`
	Existait bool   `json:"existait"`
	Mode     uint32 `json:"mode,omitempty"`
	Contenu  []byte `json:"contenu,omitempty"`
	SHA256   string `json:"sha256,omitempty"`
	Ecrit    bool   `json:"ecrit"` // l'agent l'écrit (sinon : seulement capturé)
}

// Journal est la sauvegarde (CLI-16) : écrite et synchronisée AVANT la première modification, mise à jour avant
// chaque commande. C'est elle, et elle seule, qui permet de défaire.
type Journal struct {
	Version     int            `json:"version"`
	Plateforme  string         `json:"plateforme"`
	Date        string         `json:"date"`
	Fichiers    []FichierAvant `json:"fichiers"`
	Dossiers    []string       `json:"dossiers_crees"`
	Annulations [][]string     `json:"annulations"`
	// AnnulationsFinales s'exécutent après la restauration des fichiers.
	AnnulationsFinales [][]string     `json:"annulations_finales,omitempty"`
	Surveillees        []FichierAvant `json:"surveillees"`
}

const tailleFichierMax = 4 << 20

// Moteur applique un plan et le défait.
type Moteur struct {
	Exec    Executeur
	Journal string // chemin du fichier journal
	Horloge func() time.Time
}

// Actif dit si un journal existe.
func (m *Moteur) Actif() bool {
	_, err := os.Stat(m.Journal)
	return err == nil
}

func (m *Moteur) lire() (*Journal, error) {
	b, err := os.ReadFile(m.Journal)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrInactif
	}
	if err != nil {
		return nil, err
	}
	var j Journal
	if err := json.Unmarshal(b, &j); err != nil {
		return nil, fmt.Errorf("journal illisible : %w", err)
	}
	return &j, nil
}

func (m *Moteur) ecrire(j *Journal) error {
	b, err := json.MarshalIndent(j, "", " ")
	if err != nil {
		return err
	}
	return fsatomique.Ecrire(m.Journal, b, 0o600)
}

func capturer(chemin string, ecrit bool) (FichierAvant, error) {
	f := FichierAvant{Chemin: chemin, Ecrit: ecrit}
	st, err := os.Lstat(chemin)
	if errors.Is(err, fs.ErrNotExist) {
		return f, nil
	}
	if err != nil {
		return f, err
	}
	if !st.Mode().IsRegular() || st.Size() > tailleFichierMax {
		return f, fmt.Errorf("%s : fichier ordinaire de moins de 4 Mo attendu", chemin)
	}
	b, err := os.ReadFile(chemin)
	if err != nil {
		return f, err
	}
	h := sha256.Sum256(b)
	f.Existait, f.Mode, f.Contenu, f.SHA256 = true, uint32(st.Mode().Perm()), b, hex.EncodeToString(h[:])
	return f, nil
}

func sha(chemin string) string {
	b, err := os.ReadFile(chemin)
	if err != nil {
		return ""
	}
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// Appliquer exécute le plan. Idempotent : une seconde application réutilise le journal existant (l'état d'origine
// n'est jamais ré-enregistré à partir d'un état déjà modifié, INV-07). Si un fichier surveillé change, tout est défait.
func (m *Moteur) Appliquer(ctx context.Context, pl Plan) ([]string, error) {
	j, err := m.lire()
	if errors.Is(err, ErrInactif) {
		h := m.Horloge
		if h == nil {
			h = time.Now
		}
		j = &Journal{Version: 1, Plateforme: pl.Plateforme, Date: h().UTC().Format(time.RFC3339)}
		for _, s := range pl.Surveillees {
			f, err := capturer(s, false)
			if err != nil {
				return nil, err
			}
			j.Surveillees = append(j.Surveillees, f)
		}
	} else if err != nil {
		return nil, err
	}
	var consignes []string
	connu := func(c string) bool {
		return slices.ContainsFunc(j.Fichiers, func(f FichierAvant) bool { return f.Chemin == c })
	}
	// 1. Sauvegarde de tout ce qui va changer, écrite avant la première modification.
	for _, op := range pl.Ops {
		for _, c := range []struct {
			chemin string
			ecrit  bool
		}{{op.Fichier, true}, {op.Capturer, false}} {
			if c.chemin == "" || connu(c.chemin) {
				continue
			}
			f, err := capturer(c.chemin, c.ecrit)
			if err != nil {
				return nil, err
			}
			j.Fichiers = append(j.Fichiers, f)
			if c.ecrit {
				j.Dossiers = append(j.Dossiers, dossiersAbsents(filepath.Dir(c.chemin), j.Dossiers)...)
			}
		}
	}
	if err := m.ecrire(j); err != nil {
		return nil, fmt.Errorf("sauvegarde impossible, rien n'est modifié : %w", err)
	}
	// 2. Application.
	echec := func(err error) ([]string, error) {
		if _, e2 := m.Retirer(ctx); e2 != nil && !errors.Is(e2, ErrInactif) {
			return consignes, fmt.Errorf("%w ; retour arrière incomplet : %v", err, e2)
		}
		return consignes, err
	}
	for _, op := range pl.Ops {
		switch {
		case op.Fichier != "":
			if err := os.MkdirAll(filepath.Dir(op.Fichier), 0o755); err != nil {
				return echec(err)
			}
			if err := fsatomique.Ecrire(op.Fichier, op.Contenu, op.Mode); err != nil {
				return echec(err)
			}
		case len(op.Argv) > 0:
			if len(op.DejaFait) > 0 {
				if code, _, err := m.Exec.Lancer(ctx, op.DejaFait); err == nil && code == 0 {
					consignes = append(consignes, "déjà en place, laissé tel quel : "+op.Desc)
					continue
				}
			}
			liste := &j.Annulations
			if op.AnnulationFinale {
				liste = &j.AnnulationsFinales
			}
			if len(op.Annulation) > 0 && !slices.ContainsFunc(*liste, func(a []string) bool { return slices.Equal(a, op.Annulation) }) {
				*liste = append(*liste, op.Annulation) // inscrite AVANT la commande
				if err := m.ecrire(j); err != nil {
					return echec(err)
				}
			}
			code, sortie, err := m.Exec.Lancer(ctx, op.Argv)
			switch {
			case err != nil && op.Optionnelle:
				consignes = append(consignes, "commande absente, non appliquée : "+op.Argv[0])
			case err != nil:
				return echec(fmt.Errorf("%s : %w", op.Argv[0], err))
			case code != 0 && op.Optionnelle:
				consignes = append(consignes, fmt.Sprintf("%s : code %d, non appliqué", op.Argv[0], code))
			case code != 0:
				return echec(fmt.Errorf("%s : code %d : %s", op.Argv[0], code, strings.TrimSpace(sortie)))
			}
		}
	}
	// 3. Rien de ce qui ne doit pas changer n'a changé (INV-02).
	for _, s := range j.Surveillees {
		if sha(s.Chemin) != s.SHA256 {
			return echec(fmt.Errorf("INV-02 : %s a changé pendant l'activation", s.Chemin))
		}
	}
	return consignes, nil
}

// dossiersAbsents rend les dossiers, du plus haut au plus bas, qui n'existent pas encore et que l'écriture créera.
func dossiersAbsents(dir string, deja []string) []string {
	var absents []string
	for d := dir; ; d = filepath.Dir(d) {
		if _, err := os.Stat(d); err == nil || filepath.Dir(d) == d {
			break
		}
		if !slices.Contains(deja, d) {
			absents = append(absents, d)
		}
	}
	return absents
}

// Retirer défait l'activation depuis le journal : commandes d'annulation (ordre inverse), fichiers restaurés ou
// retirés, dossiers créés retirés. Le journal n'est supprimé que si tout a réussi.
func (m *Moteur) Retirer(ctx context.Context) ([]string, error) {
	j, err := m.lire()
	if err != nil {
		return nil, err
	}
	var consignes []string
	var erreurs []string
	annuler := func(liste [][]string) {
		for i := len(liste) - 1; i >= 0; i-- {
			code, _, err := m.Exec.Lancer(ctx, liste[i])
			switch {
			case err != nil:
				consignes = append(consignes, "commande absente, annulation sans objet : "+liste[i][0])
			case code != 0:
				consignes = append(consignes, fmt.Sprintf("%s : code %d à l'annulation", liste[i][0], code))
			}
		}
	}
	annuler(j.Annulations)
	for i := len(j.Fichiers) - 1; i >= 0; i-- {
		f := j.Fichiers[i]
		if f.Existait {
			if sha(f.Chemin) != f.SHA256 {
				if err := fsatomique.Ecrire(f.Chemin, f.Contenu, os.FileMode(f.Mode)); err != nil {
					erreurs = append(erreurs, err.Error())
				}
			}
		} else if err := os.Remove(f.Chemin); err != nil && !errors.Is(err, fs.ErrNotExist) {
			erreurs = append(erreurs, err.Error())
		}
	}
	annuler(j.AnnulationsFinales)
	dossiers := slices.Clone(j.Dossiers)
	slices.SortFunc(dossiers, func(a, b string) int { return len(b) - len(a) }) // les plus profonds d'abord
	for _, d := range dossiers {
		if err := os.Remove(d); err != nil && !errors.Is(err, fs.ErrNotExist) {
			consignes = append(consignes, "dossier conservé (non vide) : "+d)
		}
	}
	for _, s := range j.Surveillees {
		if sha(s.Chemin) != s.SHA256 {
			consignes = append(consignes, s.Chemin+" a été modifié par un autre acteur depuis l'activation : laissé tel quel")
		}
	}
	if len(erreurs) > 0 {
		return consignes, fmt.Errorf("retour arrière incomplet : %s", strings.Join(erreurs, " ; "))
	}
	if err := os.Remove(m.Journal); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return consignes, err
	}
	_ = os.Remove(filepath.Dir(m.Journal)) // le dossier du journal est retiré s'il est vide
	return consignes, nil
}
