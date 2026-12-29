package signature_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"strings"
	"testing"

	"souverainnet/clients/agent/internal/essais"
	"souverainnet/clients/agent/internal/signature"
)

// CLI-11, CLI-12 : un fichier n'est accepté que signé par une clé de confiance, sur les octets exacts.
func TestVerifierEd25519(t *testing.T) {
	k := essais.NouvelleCle(t)
	autre := essais.NouvelleCle(t)
	cles, err := signature.LireCles(k.Pub)
	if err != nil {
		t.Fatal(err)
	}
	contenu := []byte(`{"version":1}`)
	sig := essais.Signer(t, contenu, k)
	if _, err := signature.Verifier(contenu, sig, cles); err != nil {
		t.Fatalf("signature valide refusée : %v", err)
	}
	if _, err := signature.Verifier(append(contenu, ' '), sig, cles); err == nil {
		t.Error("contenu altéré d'un octet accepté")
	}
	if _, err := signature.Verifier(contenu, essais.Signer(t, contenu, autre), cles); err == nil {
		t.Error("signature d'une clé inconnue acceptée")
	}
	for _, mauvaise := range []string{"", "   ", "!!!", sig[:len(sig)-4], strings.Repeat(sig+"\n", signature.SignaturesMax+1)} {
		if _, err := signature.Verifier(contenu, mauvaise, cles); err == nil {
			t.Errorf("signature mal formée acceptée : %.20q", mauvaise)
		}
	}
	if _, err := signature.Verifier(nil, sig, cles); err == nil {
		t.Error("contenu vide accepté")
	}
	if _, err := signature.Verifier(contenu, sig, nil); err == nil {
		t.Error("aucune clé de confiance : accepté")
	}
}

// CLI-12 : pendant une rotation, le fichier porte deux signatures ; chaque clé de confiance suffit.
func TestDoubleSignature(t *testing.T) {
	a, b := essais.NouvelleCle(t), essais.NouvelleCle(t)
	contenu := []byte("rotation")
	sig := essais.Signer(t, contenu, a, b)
	for _, k := range []essais.Cle{a, b} {
		cles, _ := signature.LireCles(k.Pub)
		if _, err := signature.Verifier(contenu, sig, cles); err != nil {
			t.Errorf("une des deux clés devrait suffire : %v", err)
		}
	}
}

// SEC-11 : format cosign (ECDSA P-256, SHA-256, signature DER en base64), tel que `cosign sign-blob` le produit.
func TestFormatCosign(t *testing.T) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	pub := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
	cles, err := signature.LireCles(pub)
	if err != nil {
		t.Fatal(err)
	}
	contenu := []byte("paquet")
	h := sha256.Sum256(contenu)
	sig, _ := ecdsa.SignASN1(rand.Reader, priv, h[:])
	if _, err := signature.Verifier(contenu, base64.StdEncoding.EncodeToString(sig), cles); err != nil {
		t.Fatalf("signature au format cosign refusée : %v", err)
	}
	if _, err := signature.Verifier([]byte("autre"), base64.StdEncoding.EncodeToString(sig), cles); err == nil {
		t.Error("signature cosign d'un autre contenu acceptée")
	}
}

func TestLireClesRefuse(t *testing.T) {
	p384, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	der, _ := x509.MarshalPKIXPublicKey(&p384.PublicKey)
	for nom, donnees := range map[string]string{
		"vide": "", "texte": "pas du pem",
		"P-384":     string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})),
		"mauvais":   string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})),
		"reste":     string(essais.NouvelleCle(t).Pub) + "reste",
		"corrompue": strings.Replace(string(essais.NouvelleCle(t).Pub), "MC", "XX", 1),
	} {
		if _, err := signature.LireCles([]byte(donnees)); err == nil {
			t.Errorf("%s : clé acceptée", nom)
		}
	}
}
