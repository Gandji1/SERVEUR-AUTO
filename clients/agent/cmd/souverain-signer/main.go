// souverain-signer : outil du MOA (poste de signature, jamais installé chez les utilisateurs) qui valide et signe la
// configuration du client et les manifestes de mise à jour. La clé de signature du MOA naît de la cérémonie
// (docs/securite/ceremonie-cles.md) et ne passe JAMAIS par ce dépôt : « cle-essai » ne sert qu'aux essais.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	"souverainnet/clients/agent/internal/administre"
	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/maj"
	"souverainnet/clients/agent/internal/signature"
)

const aide = `souverain-signer
  cle-essai -essai -sortie PREFIXE          paire de clés Ed25519 D'ESSAI (PREFIXE.pem privée, PREFIXE.pub.pem)
  valider-configuration -fichier F [-exiger-repli]
                                            contrôle un document de configuration avant signature ; -exiger-repli : au moins
                                            deux domaines d'amorçage, deux passerelles, DNS chiffré sur le port 443 (CLI-21)
  valider-administre -fichier F             contrôle la forme d'une décision d'organisation
  decision-organisation -organisation NOM -accord-ecrit-recu -cle K.pem -sortie administre.json
                                            décision signée d'une organisation qui administre ses appareils (N3, CLI-26)
  valider-amorcage -fichier F               contrôle un amorcage.json (adresses https, bouclage, intervalle ≥ 1 h)
  signer -fichier F -cle K.pem [-cle K2.pem]   écrit F.sig (une ligne par clé : double signature pendant une rotation)
  verifier -fichier F -cles PUB.pem         vérifie F contre F.sig
  manifeste -serie N -version V -url-base U -produit-plateforme P=FICHIER [-revoquee V]... -sortie M
                                            construit un manifeste de mise à jour (empreintes calculées)
`

type liste []string

func (l *liste) String() string     { return strings.Join(*l, ",") }
func (l *liste) Set(s string) error { *l = append(*l, s); return nil }

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, aide)
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "cle-essai":
		err = cleEssai(os.Args[2:])
	case "valider-configuration":
		err = validerConfiguration(os.Args[2:])
	case "valider-administre":
		err = validerAdministre(os.Args[2:])
	case "decision-organisation":
		err = decisionOrganisation(os.Args[2:])
	case "valider-amorcage":
		err = validerAmorcage(os.Args[2:])
	case "signer":
		err = signer(os.Args[2:])
	case "verifier":
		err = verifier(os.Args[2:])
	case "manifeste":
		err = manifeste(os.Args[2:])
	default:
		fmt.Fprint(os.Stderr, aide)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "souverain-signer :", err)
		os.Exit(1)
	}
}

func cleEssai(args []string) error {
	fs := flag.NewFlagSet("cle-essai", flag.ContinueOnError)
	essai := fs.Bool("essai", false, "confirme qu'il s'agit d'une clé d'ESSAI")
	sortie := fs.String("sortie", "", "préfixe des fichiers")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if !*essai || *sortie == "" {
		return errors.New("-essai et -sortie requis : la clé du MOA vient de la cérémonie, jamais de cet outil")
	}
	s, pub, err := signature.NouveauSignataire()
	if err != nil {
		return err
	}
	priv, err := s.PEMPrive()
	if err != nil {
		return err
	}
	if err := os.WriteFile(*sortie+".pem", priv, 0o600); err != nil {
		return err
	}
	return os.WriteFile(*sortie+".pub.pem", pub, 0o644)
}

func validerConfiguration(args []string) error {
	fs := flag.NewFlagSet("valider-configuration", flag.ContinueOnError)
	f := fs.String("fichier", "", "document")
	exiger := fs.Bool("exiger-repli", false, "exige la section repli (CLI-21, CLI-28)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	b, err := os.ReadFile(*f)
	if err != nil {
		return err
	}
	c, err := config.Lire(b)
	if err != nil {
		return err
	}
	if *exiger {
		if err := c.ExigerRepli(); err != nil {
			return err
		}
	}
	fmt.Printf("configuration valide : série %d, %d extensions, %d points, %d racines\n", c.Serie, len(c.Extensions), len(c.Resolveurs), len(c.Racines))
	return nil
}

// decisionOrganisation écrit et signe la décision d'une organisation (N3). Le MOA ne la signe qu'après avoir reçu
// l'accord écrit de l'organisation propriétaire des appareils : l'indicateur le rappelle et ne se devine pas.
func decisionOrganisation(args []string) error {
	fs := flag.NewFlagSet("decision-organisation", flag.ContinueOnError)
	org := fs.String("organisation", "", "nom de l'organisation qui administre ses appareils")
	accord := fs.Bool("accord-ecrit-recu", false, "confirme que l'accord écrit de l'organisation a été reçu")
	cle := fs.String("cle", "", "clé privée du MOA (PEM)")
	sortie := fs.String("sortie", "", "fichier administre.json à écrire (la signature va dans .sig)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if !*accord {
		return errors.New("-accord-ecrit-recu requis : la décision d'une organisation ne se signe qu'avec son accord écrit (CLI-19, CLI-26)")
	}
	if *org == "" || *cle == "" || *sortie == "" {
		return errors.New("-organisation, -cle et -sortie requis")
	}
	doc, err := json.Marshal(administre.Decision{Version: 1, Organisation: *org, Emis: time.Now().UTC().Format(time.RFC3339), ConsentementOrganisation: true})
	if err != nil {
		return err
	}
	if _, err := administre.Decoder(doc); err != nil {
		return fmt.Errorf("organisation refusée : %w", err)
	}
	if err := os.WriteFile(*sortie, doc, 0o644); err != nil {
		return err
	}
	return signer([]string{"-fichier", *sortie, "-cle", *cle})
}

func validerAdministre(args []string) error {
	fs := flag.NewFlagSet("valider-administre", flag.ContinueOnError)
	f := fs.String("fichier", "", "administre.json")
	if err := fs.Parse(args); err != nil {
		return err
	}
	b, err := os.ReadFile(*f)
	if err != nil {
		return err
	}
	d, err := administre.Decoder(b)
	if err != nil {
		return err
	}
	fmt.Printf("décision valide : organisation %q\n", d.Organisation)
	return nil
}

func signer(args []string) error {
	fs := flag.NewFlagSet("signer", flag.ContinueOnError)
	f := fs.String("fichier", "", "fichier à signer")
	var cles liste
	fs.Var(&cles, "cle", "clé privée PEM (répétable)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	b, err := os.ReadFile(*f)
	if err != nil {
		return err
	}
	if len(cles) == 0 {
		return errors.New("au moins une clé (-cle)")
	}
	var lignes []string
	for _, k := range cles {
		pem, err := os.ReadFile(k)
		if err != nil {
			return err
		}
		s, err := signature.LireSignataire(pem)
		if err != nil {
			return err
		}
		l, err := s.Signer(b)
		if err != nil {
			return err
		}
		lignes = append(lignes, l)
	}
	return os.WriteFile(*f+".sig", []byte(strings.Join(lignes, "\n")+"\n"), 0o644)
}

func verifier(args []string) error {
	fs := flag.NewFlagSet("verifier", flag.ContinueOnError)
	f := fs.String("fichier", "", "fichier")
	pub := fs.String("cles", "", "clés publiques PEM")
	if err := fs.Parse(args); err != nil {
		return err
	}
	b, err := os.ReadFile(*f)
	if err != nil {
		return err
	}
	sig, err := os.ReadFile(*f + ".sig")
	if err != nil {
		return err
	}
	p, err := os.ReadFile(*pub)
	if err != nil {
		return err
	}
	cles, err := signature.LireCles(p)
	if err != nil {
		return err
	}
	k, err := signature.Verifier(b, string(sig), cles)
	if err != nil {
		return err
	}
	fmt.Println("signature valide, clé", k.Empreinte)
	return nil
}

func manifeste(args []string) error {
	fs := flag.NewFlagSet("manifeste", flag.ContinueOnError)
	serie := fs.Uint64("serie", 0, "numéro de série, strictement croissant")
	vers := fs.String("version", "", "version de l'agent")
	base := fs.String("url-base", "", "URL de base (https) des binaires")
	sortie := fs.String("sortie", "", "fichier de sortie")
	var plat, rev liste
	fs.Var(&plat, "produit-plateforme", "plateforme=fichier, ex. linux-amd64=build/souverain-agent (répétable)")
	fs.Var(&rev, "revoquee", "version révoquée (répétable)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	m := maj.Manifeste{Version: 1, Produit: maj.Produit, Serie: *serie, Emis: time.Now().UTC().Format(time.RFC3339),
		VersionAgent: *vers, Plateformes: map[string]maj.Fichier{}, Revoquees: append([]string{}, rev...)}
	for _, p := range plat {
		nom, chemin, ok := strings.Cut(p, "=")
		if !ok {
			return errors.New("plateforme=fichier attendu")
		}
		b, err := os.ReadFile(chemin)
		if err != nil {
			return err
		}
		h := sha256.Sum256(b)
		m.Plateformes[nom] = maj.Fichier{URL: strings.TrimRight(*base, "/") + "/" + *vers + "/souverain-agent-" + nom, SHA256: hex.EncodeToString(h[:]), Taille: int64(len(b))}
	}
	out, err := json.MarshalIndent(m, "", " ")
	if err != nil {
		return err
	}
	if _, err := maj.LireManifeste(out); err != nil {
		return err
	}
	return os.WriteFile(*sortie, out, 0o644)
}

func validerAmorcage(args []string) error {
	fs := flag.NewFlagSet("valider-amorcage", flag.ContinueOnError)
	f := fs.String("fichier", "", "amorcage.json")
	if err := fs.Parse(args); err != nil {
		return err
	}
	b, err := os.ReadFile(*f)
	if err != nil {
		return err
	}
	a, err := config.DecoderAmorcage(b)
	if err != nil {
		return err
	}
	fmt.Printf("amorçage valide : %s, toutes les %d h, port %d\n", a.URLConfiguration, a.IntervalleHeures, a.Port)
	return nil
}
