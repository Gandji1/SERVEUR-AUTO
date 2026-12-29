package config

import (
	"strings"
	"testing"
)

func confRepli(r *Repli) *Configuration {
	return &Configuration{
		Extensions: []string{"bni", "afriq"},
		Resolveurs: []Point{{ID: "p1", URL: "https://203.0.113.1/dns-query", Portee: "mondial"}},
		Repli:      r,
	}
}

func repliValide() *Repli {
	return &Repli{
		Passerelles: []string{"203.0.113.10:443", "198.51.100.10:443"},
		Domaines: []DomaineRepli{
			{Amorcage: "amorcage-a.net", Contenus: "contenus-a.net", Bureau: "Bureau A"},
			{Amorcage: "amorcage-b.org", Contenus: "contenus-b.org", Bureau: "Bureau B"},
		},
	}
}

func TestCLI21_RepliValide(t *testing.T) {
	if err := confRepli(repliValide()).ExigerRepli(); err != nil {
		t.Fatal(err)
	}
	if err := (&Configuration{}).ExigerRepli(); err == nil {
		t.Fatal("un paquet sans repli est refusé")
	}
}

func TestCLI21_RepliRefuseCeQuiAffaiblitLaResilience(t *testing.T) {
	cas := map[string]func(*Repli, *Configuration){
		"un seul domaine d'amorçage":     func(r *Repli, _ *Configuration) { r.Domaines = r.Domaines[:1] },
		"une seule passerelle":           func(r *Repli, _ *Configuration) { r.Passerelles = r.Passerelles[:1] },
		"passerelles en double":          func(r *Repli, _ *Configuration) { r.Passerelles[1] = r.Passerelles[0] },
		"passerelle désignée par un nom": func(r *Repli, _ *Configuration) { r.Passerelles[1] = "passerelle.exemple.net:443" },
		"passerelle sans port":           func(r *Repli, _ *Configuration) { r.Passerelles[1] = "198.51.100.10" },
		"même bureau d'enregistrement":   func(r *Repli, _ *Configuration) { r.Domaines[1].Bureau = "Bureau A" },
		"même extension publique": func(r *Repli, _ *Configuration) {
			r.Domaines[1].Amorcage, r.Domaines[1].Contenus = "amorcage-b.net", "contenus-b.net"
		},
		"domaines imbriqués":              func(r *Repli, _ *Configuration) { r.Domaines[1].Contenus = "sous.amorcage-a.net" },
		"domaine sous une extension .bni": func(r *Repli, _ *Configuration) { r.Domaines[1].Amorcage = "amorcage-b.bni" },
		"domaine de contenus en double":   func(r *Repli, _ *Configuration) { r.Domaines[1].Contenus = "contenus-a.net" },
		"domaine invalide":                func(r *Repli, _ *Configuration) { r.Domaines[0].Amorcage = "Amorcage_A" },
		"bureau absent":                   func(r *Repli, _ *Configuration) { r.Domaines[0].Bureau = "" },
		"aucun point DNS chiffré sur 443": func(_ *Repli, c *Configuration) { c.Resolveurs[0].URL = "https://203.0.113.1:8443/dns-query" },
	}
	for nom, casser := range cas {
		r := repliValide()
		c := confRepli(r)
		casser(r, c)
		if err := c.ExigerRepli(); err == nil {
			t.Errorf("%s : devait être refusé (CLI-21, AUT-16, CLI-28)", nom)
		}
	}
}

func TestCLI21_RepliInvalideRefuseLeDocumentEntier(t *testing.T) {
	r := repliValide()
	r.Domaines = r.Domaines[:1]
	c := confRepli(r)
	if err := c.Repli.valider(c); err == nil || !strings.Contains(err.Error(), "repli") {
		t.Fatalf("%v", err)
	}
}

func TestCLI21_UnSeulDomaineDAmorcageNommeLeMinimum(t *testing.T) {
	r := repliValide()
	r.Domaines = r.Domaines[:1]
	if err := confRepli(r).ExigerRepli(); err == nil || !strings.Contains(err.Error(), "au moins deux domaines d'amorçage") {
		t.Fatalf("le refus doit nommer le minimum de CLI-21 : %v", err)
	}
	r = repliValide()
	r.Passerelles = r.Passerelles[:1]
	if err := confRepli(r).ExigerRepli(); err == nil || !strings.Contains(err.Error(), "au moins deux adresses de passerelle") {
		t.Fatalf("le refus doit nommer le minimum de CLI-21 : %v", err)
	}
}
