//go:build unix

package main

import (
	"os"
	"syscall"
)

// relancer remplace le processus par un autre exécutable (même identifiant de processus : le gestionnaire de
// services ne voit aucun redémarrage).
func relancer(chemin string, args []string) error {
	return syscall.Exec(chemin, args, os.Environ())
}
