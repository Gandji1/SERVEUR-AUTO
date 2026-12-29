//go:build windows

package main

import (
	"os"
	"os/exec"
)

// relancer démarre le nouvel exécutable puis quitte (Windows n'a pas d'exec). Non vérifié sur un vrai poste.
func relancer(chemin string, args []string) error {
	c := exec.Command(chemin, args[1:]...)
	c.Stdout, c.Stderr = os.Stdout, os.Stderr
	if err := c.Start(); err != nil {
		return err
	}
	os.Exit(0)
	return nil
}
