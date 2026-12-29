// Package publier : dépôt de code ou de base vers la plateforme (APP-03, APP-05, APP-06), bibliothèque standard seule.
//
// Quatre formes d'entrée, une seule sortie : un dossier, une archive (zip, tar, tar.gz) ou des fichiers simples sont ramenés à UNE
// archive (zip/tar/tar.gz tels quels ; dossier ou fichiers : tar.gz construit en flux dans un fichier temporaire, jamais en mémoire).
// Aucune limite de taille n'est posée ici : le garde-fou est le quota de l'organisation, côté serveur.
package publier

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Paquet : l'archive prête à déposer.
type Paquet struct {
	Chemin string
	Format string // zip, tar, tar.gz, sql, sql.gz, dump
	SHA256 string
	Taille int64
	// Temporaire : le fichier a été construit ici et sera supprimé par Nettoyer.
	Temporaire bool
}

// Nettoyer supprime l'archive construite (jamais un fichier de l'utilisateur).
func (p *Paquet) Nettoyer() {
	if p.Temporaire {
		_ = os.Remove(p.Chemin)
	}
}

// FormatDeFichier déduit le format du nom (insensible à la casse) ; vide si le nom ne dit rien.
func FormatDeFichier(nom string) string {
	n := strings.ToLower(nom)
	switch {
	case strings.HasSuffix(n, ".tar.gz"), strings.HasSuffix(n, ".tgz"):
		return "tar.gz"
	case strings.HasSuffix(n, ".tar"):
		return "tar"
	case strings.HasSuffix(n, ".zip"):
		return "zip"
	case strings.HasSuffix(n, ".sql.gz"):
		return "sql.gz"
	case strings.HasSuffix(n, ".sql"):
		return "sql"
	case strings.HasSuffix(n, ".dump"):
		return "dump"
	}
	return ""
}

// Preparer ramène les chemins donnés à un Paquet. nature « base » : un seul fichier (sql, sql.gz, dump) ou une archive.
func Preparer(chemins []string, nature string, exclure []string) (*Paquet, error) {
	if len(chemins) == 0 {
		return nil, errors.New("aucun chemin à publier : indiquer un dossier, une archive ou des fichiers")
	}
	if len(chemins) == 1 {
		st, err := os.Stat(chemins[0])
		if err != nil {
			return nil, err
		}
		if !st.IsDir() {
			f := FormatDeFichier(chemins[0])
			if f != "" {
				return empreinte(chemins[0], f, false)
			}
			if nature == "base" {
				return nil, fmt.Errorf("%s : format de base non reconnu (sql, sql.gz, dump, ou une archive)", chemins[0])
			}
		}
	}
	if nature == "base" {
		return nil, errors.New("une base se dépose en UN fichier (sql, sql.gz, dump) ou une archive")
	}
	return construireTarGz(chemins, exclure)
}

func empreinte(chemin, format string, temporaire bool) (*Paquet, error) {
	f, err := os.Open(chemin)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return nil, err
	}
	return &Paquet{Chemin: chemin, Format: format, SHA256: hex.EncodeToString(h.Sum(nil)), Taille: n, Temporaire: temporaire}, nil
}

func exclu(rel string, exclure []string) bool {
	for _, m := range exclure {
		if ok, _ := filepath.Match(m, filepath.Base(rel)); ok {
			return true
		}
		if ok, _ := filepath.Match(m, rel); ok {
			return true
		}
	}
	return false
}

// construireTarGz : un dossier (son contenu, à la racine de l'archive) ou plusieurs fichiers (par leur nom de base). Les liens
// symboliques et les fichiers spéciaux sont REFUSÉS (le serveur les refuse aussi) : mieux vaut le savoir avant l'envoi.
func construireTarGz(chemins []string, exclure []string) (*Paquet, error) {
	tmp, err := os.CreateTemp("", "souverain-paquet-*.tar.gz")
	if err != nil {
		return nil, err
	}
	nom := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			tmp.Close()
			os.Remove(nom)
		}
	}()
	gz := gzip.NewWriter(tmp)
	tw := tar.NewWriter(gz)
	vus := map[string]bool{}
	ajouter := func(abs, rel string, info fs.FileInfo) error {
		rel = filepath.ToSlash(rel)
		if vus[rel] {
			return fmt.Errorf("%s : nom en double dans le paquet", rel)
		}
		vus[rel] = true
		if info.Mode()&fs.ModeSymlink != 0 || (!info.Mode().IsRegular() && !info.IsDir()) {
			return fmt.Errorf("%s : lien symbolique ou fichier spécial refusé", abs)
		}
		h, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		h.Name, h.Uid, h.Gid, h.Uname, h.Gname = rel, 0, 0, "", ""
		if info.IsDir() {
			h.Name += "/"
		}
		if err := tw.WriteHeader(h); err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}
		f, err := os.Open(abs)
		if err != nil {
			return err
		}
		defer f.Close()
		_, err = io.Copy(tw, f)
		return err
	}
	for _, c := range chemins {
		info, err := os.Lstat(c)
		if err != nil {
			return nil, err
		}
		if !info.IsDir() {
			if err := ajouter(c, filepath.Base(c), info); err != nil {
				return nil, err
			}
			continue
		}
		err = filepath.WalkDir(c, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			rel, _ := filepath.Rel(c, p)
			if rel == "." {
				return nil
			}
			if exclu(rel, exclure) {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			fi, err := d.Info()
			if err != nil {
				return err
			}
			return ajouter(p, rel, fi)
		})
		if err != nil {
			return nil, err
		}
	}
	if len(vus) == 0 {
		return nil, errors.New("rien à publier : le dossier est vide")
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gz.Close(); err != nil {
		return nil, err
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	ok = true
	return empreinte(nom, "tar.gz", true)
}

// Noms retourne les chemins déposés, triés (pour l'affichage).
func Noms(chemins []string) string {
	c := append([]string(nil), chemins...)
	sort.Strings(c)
	return strings.Join(c, ", ")
}
