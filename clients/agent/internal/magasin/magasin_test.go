package magasin_test

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"souverainnet/clients/agent/internal/essais"
	"souverainnet/clients/agent/internal/magasin"
)

// banc fabrique un paquet (clés d'amorçage, configuration initiale) et un magasin vide.
type banc struct {
	t    *testing.T
	m    *magasin.Magasin
	conf string
}

func nouveau(t *testing.T, o essais.Options, initiales ...essais.Cle) *banc {
	t.Helper()
	conf, donnees := t.TempDir(), t.TempDir()
	if len(initiales) == 0 {
		initiales = o.ClesConfig
	}
	var pub []byte
	for _, k := range initiales {
		pub = append(pub, k.Pub...)
	}
	must(t, os.WriteFile(filepath.Join(conf, "cles-configuration.pem"), pub, 0o644))
	b := essais.Config(t, o)
	must(t, os.WriteFile(filepath.Join(conf, "configuration-initiale.json"), b, 0o644))
	must(t, os.WriteFile(filepath.Join(conf, "configuration-initiale.json.sig"), []byte(essais.Signer(t, b, initiales...)), 0o644))
	return &banc{t: t, m: &magasin.Magasin{Conf: conf, Donnees: donnees}, conf: conf}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func (b *banc) proposer(o essais.Options, signataires ...essais.Cle) error {
	c := essais.Config(b.t, o)
	_, err := b.m.Accepter(c, essais.Signer(b.t, c, signataires...))
	return err
}

// CLI-12 : la configuration initiale du paquet sert hors connexion, puis le cache signé prend le relais.
func TestConfigurationInitialeEtCache(t *testing.T) {
	k := essais.NouvelleCle(t)
	o := essais.Options{Serie: 1, ClesConfig: []essais.Cle{k}, ClesMAJ: []essais.Cle{k}, Extensions: []string{"bni"}}
	b := nouveau(t, o)
	c, _, err := b.m.Charger()
	if err != nil || c.Serie != 1 {
		t.Fatalf("configuration initiale : %v", err)
	}
	o.Serie, o.Extensions = 2, []string{"bni", "afriq"}
	must(t, b.proposer(o, k))
	// Redémarrage : un nouveau magasin sur les mêmes dossiers retrouve la série 2 sans réseau.
	m2 := &magasin.Magasin{Conf: b.conf, Donnees: b.m.Donnees}
	c, _, err = m2.Charger()
	if err != nil || c.Serie != 2 || len(c.Extensions) != 2 {
		t.Fatalf("cache non repris : %v %+v", err, c)
	}
}

// CLI-12, DNS-01 : une configuration plus ancienne ou rejouée est refusée (réserve ouverte de DNS-01).
func TestRefusRetourEnArriere(t *testing.T) {
	k := essais.NouvelleCle(t)
	o := essais.Options{Serie: 5, ClesConfig: []essais.Cle{k}, ClesMAJ: []essais.Cle{k}}
	b := nouveau(t, o)
	o.Serie = 6
	must(t, b.proposer(o, k))
	for _, s := range []uint64{6, 5, 1} {
		o.Serie = s
		o.Extensions = []string{"anciennes"} // contenu différent, série non croissante
		if err := b.proposer(o, k); !errors.Is(err, magasin.ErrRetour) {
			t.Errorf("série %d : %v", s, err)
		}
	}
	c, _, _ := b.m.Charger()
	if c.Serie != 6 || c.Extensions[0] == "anciennes" {
		t.Error("une configuration refusée a modifié le cache")
	}
	// Rejeu à l'identique : sans effet, sans erreur (idempotence).
	o.Serie, o.Extensions = 6, nil
	if err := b.proposer(o, k); err != nil {
		t.Errorf("rejeu à l'identique : %v", err)
	}
}

// CLI-11, CLI-12 : configuration altérée ou signée par une clé inconnue.
func TestRefusSignatureInvalide(t *testing.T) {
	k, autre := essais.NouvelleCle(t), essais.NouvelleCle(t)
	o := essais.Options{Serie: 1, ClesConfig: []essais.Cle{k}, ClesMAJ: []essais.Cle{k}}
	b := nouveau(t, o)
	o.Serie = 2
	if err := b.proposer(o, autre); !errors.Is(err, magasin.ErrSignature) {
		t.Errorf("clé inconnue : %v", err)
	}
	c := essais.Config(t, o)
	sig := essais.Signer(t, c, k)
	if _, err := b.m.Accepter(append(c, ' '), sig); !errors.Is(err, magasin.ErrSignature) {
		t.Errorf("contenu altéré : %v", err)
	}
	if _, err := b.m.Accepter(c, ""); !errors.Is(err, magasin.ErrSignature) {
		t.Errorf("sans signature : %v", err)
	}
}

// CLI-12 : rotation de la clé de configuration, de bout en bout.
func TestRotationDeCle(t *testing.T) {
	k1, k2 := essais.NouvelleCle(t), essais.NouvelleCle(t)
	o := essais.Options{Serie: 1, ClesConfig: []essais.Cle{k1}, ClesMAJ: []essais.Cle{k1}}
	b := nouveau(t, o)
	// 1. k2 n'est pas encore de confiance : une configuration qu'elle seule signe est refusée.
	o2 := essais.Options{Serie: 2, ClesConfig: []essais.Cle{k2}, ClesMAJ: []essais.Cle{k2}}
	if err := b.proposer(o2, k2); !errors.Is(err, magasin.ErrSignature) {
		t.Fatalf("clé non encore introduite : %v", err)
	}
	// 2. La configuration signée par k1 introduit k2 (k1 et k2 de confiance) : double signature.
	oIntro := essais.Options{Serie: 2, ClesConfig: []essais.Cle{k1, k2}, ClesMAJ: []essais.Cle{k1, k2}}
	must(t, b.proposer(oIntro, k1, k2))
	// 3. k2 signe seule : acceptée, et retire k1.
	o3 := essais.Options{Serie: 3, ClesConfig: []essais.Cle{k2}, ClesMAJ: []essais.Cle{k2}}
	must(t, b.proposer(o3, k2))
	// 4. k1, révoquée, n'est plus acceptée, même avec une série plus haute.
	o4 := essais.Options{Serie: 4, ClesConfig: []essais.Cle{k1}, ClesMAJ: []essais.Cle{k1}}
	if err := b.proposer(o4, k1); !errors.Is(err, magasin.ErrSignature) {
		t.Fatalf("clé révoquée acceptée : %v", err)
	}
	// 5. Après redémarrage, l'état de confiance est conservé.
	m2 := &magasin.Magasin{Conf: b.conf, Donnees: b.m.Donnees}
	if _, err := m2.Accepter(essais.Config(t, o4), essais.Signer(t, essais.Config(t, o4), k1)); !errors.Is(err, magasin.ErrSignature) {
		t.Fatalf("après redémarrage, clé révoquée acceptée : %v", err)
	}
	c, _, err := m2.Charger()
	must(t, err)
	cles, _ := c.Cles()
	if len(cles) != 1 || cles[0].Empreinte == "" {
		t.Errorf("clés de confiance après rotation : %d", len(cles))
	}
}

// CLI-12 : un cache altéré sur le disque n'est jamais appliqué ; la configuration initiale reprend.
func TestCacheAltere(t *testing.T) {
	k := essais.NouvelleCle(t)
	o := essais.Options{Serie: 1, ClesConfig: []essais.Cle{k}, ClesMAJ: []essais.Cle{k}, Extensions: []string{"bni"}}
	b := nouveau(t, o)
	o.Serie, o.Extensions = 2, []string{"bni", "afriq"}
	must(t, b.proposer(o, k))
	chemin := filepath.Join(b.m.Donnees, "configuration.json")
	raw, err := os.ReadFile(chemin)
	must(t, err)
	for i := range raw { // altère un octet au milieu
		if i == len(raw)/2 {
			raw[i] ^= 0x01
		}
	}
	must(t, os.WriteFile(chemin, raw, 0o640))
	c, _, err := b.m.Charger()
	if err != nil || c.Serie != 1 {
		t.Fatalf("un cache altéré doit laisser la configuration initiale : %v %+v", err, c)
	}
	must(t, os.WriteFile(chemin, []byte("pas du json"), 0o640))
	if c, _, err = b.m.Charger(); err != nil || c.Serie != 1 {
		t.Errorf("cache illisible : %v", err)
	}
}

// CLI-06 : une extension retirée de la configuration signée disparaît de l'ensemble résolu (E-13).
func TestExtensionRetiree(t *testing.T) {
	k := essais.NouvelleCle(t)
	o := essais.Options{Serie: 1, ClesConfig: []essais.Cle{k}, ClesMAJ: []essais.Cle{k}, Extensions: []string{"bni", "zeta"}}
	b := nouveau(t, o)
	o.Serie, o.Extensions = 2, []string{"bni"}
	must(t, b.proposer(o, k))
	c, _, _ := b.m.Charger()
	if _, ok := c.EnsembleExtensions()["zeta"]; ok {
		t.Error("extension retirée toujours résolue")
	}
}

// Sans configuration initiale ni cache, rien n'est résolu : échec explicite.
func TestAucuneConfiguration(t *testing.T) {
	m := &magasin.Magasin{Conf: t.TempDir(), Donnees: t.TempDir()}
	if _, _, err := m.Charger(); !errors.Is(err, magasin.ErrAbsente) {
		t.Errorf("attendu ErrAbsente, obtenu %v", err)
	}
}
