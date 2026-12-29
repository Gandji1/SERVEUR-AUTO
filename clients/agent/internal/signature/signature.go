// Package signature : vérification des fichiers signés du client (CLI-11, CLI-12, SEC-11).
//
// Deux formes de clé publique PEM « PUBLIC KEY » (PKIX) sont acceptées, les mêmes que celles du dépôt :
//   - Ed25519 : signature détachée de 64 octets en base64 sur les OCTETS EXACTS du fichier. C'est le mécanisme de
//     la liste signée des extensions (apps/api/src/domaine/configuration-signee.ts, DNS-01) ;
//   - ECDSA P-256 : signature DER en base64 sur SHA-256 du fichier, format produit par `cosign sign-blob --key`
//     (chaîne de signature du dépôt, SEC-11), vérifiable sans cosign.
//
// Un fichier de signatures peut porter plusieurs lignes (une par clé) : pendant une rotation, le fichier est signé
// par l'ancienne et la nouvelle clé, et chaque client en vérifie la sienne (CLI-12).
package signature

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"strings"
)

const (
	// TailleMax borne tout fichier signé lu en mémoire.
	TailleMax = 1 << 20
	// SignaturesMax borne le nombre de lignes d'un fichier de signatures.
	SignaturesMax = 8
)

// ErrInvalide : aucune clé de confiance n'a signé ces octets.
var ErrInvalide = errors.New("signature absente ou invalide")

// Cle est une clé publique de confiance.
type Cle struct {
	pub       any
	Empreinte string // SHA-256 (hexadécimal) de la forme DER PKIX
	PEM       []byte
}

// LireCles lit une ou plusieurs clés publiques PEM concaténées. Toute autre forme est refusée.
func LireCles(donnees []byte) ([]Cle, error) {
	var cles []Cle
	rest := donnees
	for len(bytes.TrimSpace(rest)) > 0 {
		var b *pem.Block
		b, rest = pem.Decode(rest)
		if b == nil || b.Type != "PUBLIC KEY" {
			return nil, errors.New("clé : PEM « PUBLIC KEY » attendu")
		}
		pk, err := x509.ParsePKIXPublicKey(b.Bytes)
		if err != nil {
			return nil, fmt.Errorf("clé : %w", err)
		}
		switch k := pk.(type) {
		case ed25519.PublicKey:
		case *ecdsa.PublicKey:
			if k.Curve != elliptic.P256() {
				return nil, errors.New("clé : ECDSA P-256 attendu")
			}
		default:
			return nil, errors.New("clé : Ed25519 ou ECDSA P-256 attendu")
		}
		h := sha256.Sum256(b.Bytes)
		cles = append(cles, Cle{pub: pk, Empreinte: hex.EncodeToString(h[:]), PEM: pem.EncodeToMemory(b)})
	}
	if len(cles) == 0 {
		return nil, errors.New("clé : aucune clé")
	}
	return cles, nil
}

// Verifier rend la clé qui a signé contenu, ou ErrInvalide. signatures : une signature base64 par ligne.
func Verifier(contenu []byte, signatures string, cles []Cle) (Cle, error) {
	if len(contenu) == 0 || len(contenu) > TailleMax || len(cles) == 0 {
		return Cle{}, ErrInvalide
	}
	lignes := strings.Fields(signatures)
	if len(lignes) == 0 || len(lignes) > SignaturesMax {
		return Cle{}, ErrInvalide
	}
	h := sha256.Sum256(contenu)
	for _, l := range lignes {
		sig, err := base64.StdEncoding.DecodeString(l)
		if err != nil {
			continue
		}
		for _, c := range cles {
			switch k := c.pub.(type) {
			case ed25519.PublicKey:
				if len(sig) == ed25519.SignatureSize && ed25519.Verify(k, contenu, sig) {
					return c, nil
				}
			case *ecdsa.PublicKey:
				if ecdsa.VerifyASN1(k, h[:], sig) {
					return c, nil
				}
			}
		}
	}
	return Cle{}, ErrInvalide
}

// Empreintes rend les empreintes des clés, pour la consignation.
func Empreintes(cles []Cle) []string {
	r := make([]string, len(cles))
	for i, c := range cles {
		r[i] = c.Empreinte
	}
	return r
}

// PEMs rend les clés sous forme PEM, une chaîne par clé.
func PEMs(cles []Cle) []string {
	r := make([]string, len(cles))
	for i, c := range cles {
		r[i] = string(c.PEM)
	}
	return r
}

// Concat rend les clés PEM concaténées.
func Concat(cles []Cle) []byte {
	var b bytes.Buffer
	for _, c := range cles {
		b.Write(c.PEM)
	}
	return b.Bytes()
}
