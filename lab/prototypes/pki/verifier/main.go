// Prototype T0-07 « PKI » (E-18) : vérification x509 de Go, celle du client de bureau (ADR-15).
// Usage : verifier <racine.pem> <inter.pem> <feuille.pem> <nom DNS ou IP> ; sortie « accepte » ou « refuse : … ».
package main

import (
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"os"
)

func charger(chemin string) *x509.Certificate {
	b, err := os.ReadFile(chemin)
	if err != nil {
		panic(err)
	}
	bloc, _ := pem.Decode(b)
	c, err := x509.ParseCertificate(bloc.Bytes)
	if err != nil {
		panic(err)
	}
	return c
}

func main() {
	racines, inter := x509.NewCertPool(), x509.NewCertPool()
	racines.AddCert(charger(os.Args[1]))
	inter.AddCert(charger(os.Args[2]))
	f := charger(os.Args[3])
	opts := x509.VerifyOptions{Roots: racines, Intermediates: inter, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	if os.Args[4] != "" {
		opts.DNSName = os.Args[4]
	}
	if _, err := f.Verify(opts); err != nil {
		fmt.Println("refuse :", err)
		return
	}
	fmt.Println("accepte")
}
