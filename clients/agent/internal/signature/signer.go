package signature

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
)

// Signataire produit des signatures ; il sert à l'outil de signature du MOA et aux clés d'ESSAI des tests.
type Signataire struct {
	priv any
}

// LireSignataire lit une clé privée PKCS#8 en PEM (Ed25519 ou ECDSA P-256).
func LireSignataire(pemPriv []byte) (*Signataire, error) {
	b, _ := pem.Decode(pemPriv)
	if b == nil || b.Type != "PRIVATE KEY" {
		return nil, errors.New("clé privée : PEM « PRIVATE KEY » (PKCS#8) attendu")
	}
	k, err := x509.ParsePKCS8PrivateKey(b.Bytes)
	if err != nil {
		return nil, err
	}
	switch k.(type) {
	case ed25519.PrivateKey, *ecdsa.PrivateKey:
		return &Signataire{priv: k}, nil
	}
	return nil, errors.New("clé privée : Ed25519 ou ECDSA P-256 attendu")
}

// NouveauSignataire fabrique une paire Ed25519. À n'employer que pour des clés d'ESSAI : la clé du MOA naît de la
// cérémonie (docs/securite/ceremonie-cles.md), jamais ici.
func NouveauSignataire() (*Signataire, []byte, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return nil, nil, err
	}
	return &Signataire{priv: priv}, pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}), nil
}

// PEMPrive sérialise la clé privée (essais seulement).
func (s *Signataire) PEMPrive() ([]byte, error) {
	der, err := x509.MarshalPKCS8PrivateKey(s.priv)
	if err != nil {
		return nil, err
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), nil
}

// Signer rend la signature détachée en base64.
func (s *Signataire) Signer(contenu []byte) (string, error) {
	switch k := s.priv.(type) {
	case ed25519.PrivateKey:
		return base64.StdEncoding.EncodeToString(ed25519.Sign(k, contenu)), nil
	case *ecdsa.PrivateKey:
		h := sha256.Sum256(contenu)
		sig, err := ecdsa.SignASN1(rand.Reader, k, h[:])
		if err != nil {
			return "", err
		}
		return base64.StdEncoding.EncodeToString(sig), nil
	}
	return "", errors.New("clé privée non prise en charge")
}
