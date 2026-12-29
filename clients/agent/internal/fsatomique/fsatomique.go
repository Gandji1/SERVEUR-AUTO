// Package fsatomique : écriture de fichiers qui survit à une coupure (aucune écriture à moitié visible, INV-04).
package fsatomique

import (
	"fmt"
	"os"
	"path/filepath"
)

// Ecrire écrit contenu dans chemin : fichier temporaire voisin, fsync, renommage, fsync du dossier.
func Ecrire(chemin string, contenu []byte, mode os.FileMode) error {
	dir := filepath.Dir(chemin)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".tmp-"+filepath.Base(chemin)+"-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(tmp)
		}
	}()
	if _, err = f.Write(contenu); err != nil {
		_ = f.Close()
		return err
	}
	if err = f.Chmod(mode); err != nil {
		_ = f.Close()
		return err
	}
	if err = f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	if err = os.Rename(tmp, chemin); err != nil {
		return fmt.Errorf("renommage : %w", err)
	}
	ok = true
	if d, err := os.Open(dir); err == nil { // la synchronisation du dossier n'existe pas partout : sans effet sinon
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}
