//go:build windows

// Installateur Windows « un seul fichier » : double-clic, UNE question en français, puis l'installation Windows habituelle.
// Il embarque le paquet MSI de l'agent (hors ligne) et en contrôle la SOMME SHA-256 avant de le proposer. Il n'active rien
// (INV-03) : l'activation reste un second geste, avec accord. Aucune installation silencieuse (CLI-19) : Windows affiche sa
// propre demande d'autorisation. Bibliothèque standard seulement. Construction : construire.sh.
package main

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

//go:embed paquet.msi
var paquet []byte

// Posées à la construction (-ldflags -X) : somme SHA-256 du MSI embarqué et version.
var (
	sommeAttendue string
	version       string
)

const (
	mbYesNo     = 0x00000004
	mbQuestion  = 0x00000020
	mbInfo      = 0x00000040
	mbError     = 0x00000010
	idYes       = 6
	titre       = "SouverainNet"
	swShow      = 1
	succesShell = 32
)

var (
	user32       = syscall.NewLazyDLL("user32.dll")
	shell32      = syscall.NewLazyDLL("shell32.dll")
	messageBoxW  = user32.NewProc("MessageBoxW")
	shellExecute = shell32.NewProc("ShellExecuteW")
)

func boite(texte string, drapeaux uintptr) int {
	t, _ := syscall.UTF16PtrFromString(texte)
	c, _ := syscall.UTF16PtrFromString(titre)
	r, _, _ := messageBoxW.Call(0, uintptr(unsafe.Pointer(t)), uintptr(unsafe.Pointer(c)), drapeaux)
	return int(r)
}

func main() {
	somme := sha256.Sum256(paquet)
	if sommeAttendue == "" || hex.EncodeToString(somme[:]) != sommeAttendue {
		boite("Ce fichier est abîmé : la somme de contrôle ne correspond pas. Rien n'a été installé.\n\nRécupérez-le de nouveau depuis la source d'origine.", mbError)
		os.Exit(5)
	}
	question := "Acceptez-vous de travailler dans l'environnement SouverainNet ?\n\n" +
		"Cela installe sur cet ordinateur un petit programme (version " + version + ") qui permet d'ouvrir les sites de la plateforme.\n\n" +
		"• Rien n'est activé tout de suite : l'activation demande de nouveau votre accord.\n" +
		"• Windows va vous demander son autorisation.\n" +
		"• Vous pouvez tout retirer ensuite : Paramètres, Applications, « SouverainNet »."
	if boite(question, mbYesNo|mbQuestion) != idYes {
		boite("D'accord : rien n'a été installé.", mbInfo)
		return
	}
	dossier := filepath.Join(os.TempDir(), "SouverainNet-installation")
	if err := os.MkdirAll(dossier, 0o700); err != nil {
		boite("Impossible de préparer l'installation : "+err.Error(), mbError)
		os.Exit(9)
	}
	msi := filepath.Join(dossier, "souverain-agent-"+version+".msi")
	if err := os.WriteFile(msi, paquet, 0o600); err != nil {
		boite("Impossible d'écrire le paquet : "+err.Error(), mbError)
		os.Exit(9)
	}
	verbe, _ := syscall.UTF16PtrFromString("open")
	fichier, _ := syscall.UTF16PtrFromString(msi)
	r, _, _ := shellExecute.Call(0, uintptr(unsafe.Pointer(verbe)), uintptr(unsafe.Pointer(fichier)), 0, 0, swShow)
	if r <= succesShell {
		boite("Windows n'a pas pu ouvrir le paquet d'installation (code "+itoa(int(r))+").\n\nNotez ce code et envoyez-le.", mbError)
		os.Exit(10)
	}
	boite("L'installation de Windows s'ouvre maintenant.\n\nAcceptez la demande d'autorisation, puis laissez-la se terminer.\nQuand elle est finie, SouverainNet est installé mais PAS encore activé.", mbInfo)
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	s := ""
	for n > 0 {
		s = string(rune('0'+n%10)) + s
		n /= 10
	}
	return s
}
