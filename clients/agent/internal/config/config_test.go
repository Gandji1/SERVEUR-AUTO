package config_test

import (
	"crypto/x509"
	"encoding/json"
	"testing"

	"souverainnet/clients/agent/internal/config"
	"souverainnet/clients/agent/internal/essais"
	"souverainnet/clients/agent/internal/version"
)

func base(t *testing.T) essais.Options {
	k := essais.NouvelleCle(t)
	return essais.Options{ClesConfig: []essais.Cle{k}, ClesMAJ: []essais.Cle{k}}
}

// CLI-06, DNS-01 : aucune extension codée en dur ; seul le document signé fait foi.
func TestLireConfiguration(t *testing.T) {
	o := base(t)
	o.Extensions = []string{"bni", "monext"}
	c, err := config.Lire(essais.Config(t, o))
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := c.EnsembleExtensions()["monext"]; !ok || len(c.EnsembleExtensions()) != 2 {
		t.Errorf("ensemble inattendu : %v", c.Extensions)
	}
}

// CLI-12 : tout document invalide est refusé en entier.
func TestConfigurationInvalide(t *testing.T) {
	o := base(t)
	bon := essais.Config(t, o)
	var m map[string]any
	_ = json.Unmarshal(bon, &m)
	cas := map[string]func(map[string]any){
		"version 2":                func(m map[string]any) { m["version"] = 2 },
		"série 0":                  func(m map[string]any) { m["serie"] = 0 },
		"date":                     func(m map[string]any) { m["emis"] = "hier" },
		"extension vide":           func(m map[string]any) { m["extensions"] = []string{} },
		"extension majuscule":      func(m map[string]any) { m["extensions"] = []string{"BNI"} },
		"extension à tiret double": func(m map[string]any) { m["extensions"] = []string{"a--b"} },
		"extension avec point":     func(m map[string]any) { m["extensions"] = []string{"a.b"} },
		"extension en double":      func(m map[string]any) { m["extensions"] = []string{"bni", "bni"} },
		"point http": func(m map[string]any) {
			m["resolveurs"] = []map[string]any{{"id": "a", "url": "http://x/y", "portee": "mondial"}}
		},
		"point avec identifiants": func(m map[string]any) {
			m["resolveurs"] = []map[string]any{{"id": "a", "url": "https://u:p@x/y", "portee": "mondial"}}
		},
		"portée inconnue": func(m map[string]any) {
			m["resolveurs"] = []map[string]any{{"id": "a", "url": "https://x/y", "portee": "lune"}}
		},
		"empreinte": func(m map[string]any) {
			m["resolveurs"] = []map[string]any{{"id": "a", "url": "https://x/y", "portee": "local", "spki_sha256": []string{"zz"}}}
		},
		"sans clé":            func(m map[string]any) { m["cles_configuration"] = []string{} },
		"clé illisible":       func(m map[string]any) { m["cles_mise_a_jour"] = []string{"nop"} },
		"version révoquée":    func(m map[string]any) { m["revocations"] = map[string]any{"versions": []string{"1.x"}} },
		"origine avec chemin": func(m map[string]any) { m["sonde"] = map[string]any{"origines": []string{"https://a.example/x"}} },
		"origine http":        func(m map[string]any) { m["sonde"] = map[string]any{"origines": []string{"http://a.example"}} },
		"champ inconnu":       func(m map[string]any) { m["telemetrie"] = true },
	}
	for nom, f := range cas {
		c := map[string]any{}
		for k, v := range m {
			c[k] = v
		}
		f(c)
		b, _ := json.Marshal(c)
		if _, err := config.Lire(b); err == nil {
			t.Errorf("%s : accepté", nom)
		}
	}
	if _, err := config.Lire(append(append([]byte{}, bon...), []byte(` {}`)...)); err == nil {
		t.Error("données après le document : accepté")
	}
}

// E-18 : une racine sans contraintes de noms, ou qui sort des extensions, n'est jamais installée chez l'utilisateur.
func TestRacineContrainte(t *testing.T) {
	ext := []string{"bni", "afriq"}
	if _, err := config.LireRacine([]byte(essais.Racine(t, ext, nil)), ext); err != nil {
		t.Fatalf("racine conforme refusée : %v", err)
	}
	refus := map[string]func(*x509.Certificate){
		"hors extension":   func(c *x509.Certificate) { c.PermittedDNSDomains = []string{"bni", "com"} },
		"aucun nom permis": func(c *x509.Certificate) { c.PermittedDNSDomains = nil },
		"non critique":     func(c *x509.Certificate) { c.PermittedDNSDomainsCritical = false },
		"IP libres":        func(c *x509.Certificate) { c.ExcludedIPRanges = nil },
		"courriel libre":   func(c *x509.Certificate) { c.PermittedEmailAddresses = nil },
		"URI libres":       func(c *x509.Certificate) { c.PermittedURIDomains = nil },
		"pas une autorité": func(c *x509.Certificate) { c.IsCA = false },
	}
	for nom, f := range refus {
		if _, err := config.LireRacine([]byte(essais.Racine(t, ext, f)), ext); err == nil {
			t.Errorf("%s : racine acceptée", nom)
		}
	}
	// Une racine dont l'extension n'est plus dans la configuration est refusée (E-13).
	if _, err := config.LireRacine([]byte(essais.Racine(t, ext, nil)), []string{"bni"}); err == nil {
		t.Error("racine sur une extension retirée : acceptée")
	}
	// La configuration refuse en entier un document qui porte une racine non contrainte.
	var m map[string]any
	_ = json.Unmarshal(essais.Config(t, base(t)), &m)
	m["racines"] = []string{essais.Racine(t, []string{"bni"}, func(c *x509.Certificate) { c.ExcludedIPRanges = nil })}
	b, _ := json.Marshal(m)
	if _, err := config.Lire(b); err == nil {
		t.Error("configuration avec une racine non contrainte acceptée")
	}
}

// CLI-08 : l'unique activité périodique ne peut pas être configurée à moins d'une heure.
func TestIntervalleMinimum(t *testing.T) {
	for _, h := range []int{-1, 169} {
		b, _ := json.Marshal(map[string]any{"url_configuration": "https://acces.example/c.json", "intervalle_heures": h})
		if _, err := config.DecoderAmorcage(b); err == nil {
			t.Errorf("intervalle %d h accepté", h)
		}
	}
	b, _ := json.Marshal(map[string]any{"url_configuration": "https://acces.example/c.json", "intervalle_heures": 1})
	a, err := config.DecoderAmorcage(b)
	if err != nil || a.IntervalleHeures != 1 || a.Adresse != config.AdresseDefaut {
		t.Errorf("intervalle d'une heure refusé ou défauts faux : %v %+v", err, a)
	}
	b, _ = json.Marshal(map[string]any{"url_configuration": "https://acces.example/c.json"})
	if a, _ := config.DecoderAmorcage(b); a == nil || a.IntervalleHeures != 6 {
		t.Error("défaut de 6 h attendu")
	}
}

// CLI-14 : l'adresse d'écoute de l'amorçage est de bouclage.
func TestAmorcageBouclage(t *testing.T) {
	for _, adr := range []string{"0.0.0.0", "192.168.1.5", "8.8.8.8", "::", "nom.example"} {
		b, _ := json.Marshal(map[string]any{"url_configuration": "https://acces.example/c.json", "adresse": adr})
		if _, err := config.DecoderAmorcage(b); err == nil {
			t.Errorf("adresse %s acceptée", adr)
		}
	}
	for _, adr := range []string{"127.0.53.1", "127.0.0.1", "::1"} {
		b, _ := json.Marshal(map[string]any{"url_configuration": "https://acces.example/c.json", "adresse": adr})
		if _, err := config.DecoderAmorcage(b); err != nil {
			t.Errorf("adresse %s refusée : %v", adr, err)
		}
	}
	b, _ := json.Marshal(map[string]any{"url_configuration": "http://acces.example/c.json"})
	if _, err := config.DecoderAmorcage(b); err == nil {
		t.Error("URL http acceptée")
	}
}

// CLI-11 : versions révoquées et version minimale.
func TestVersionRevoquee(t *testing.T) {
	o := base(t)
	o.Revoquees = []string{"1.2.0"}
	o.VersionMin = "1.1.0"
	c, err := config.Lire(essais.Config(t, o))
	if err != nil {
		t.Fatal(err)
	}
	for v, attendu := range map[string]bool{"1.0.9": true, "1.1.0": false, "1.2.0": true, "1.2.1": false} {
		vv, _ := version.Parse(v)
		if c.VersionRevoquee(vv) != attendu {
			t.Errorf("version %s : révoquée = %v attendu", v, attendu)
		}
	}
}
