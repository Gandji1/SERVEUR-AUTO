package sonde_test

import (
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"souverainnet/clients/agent/internal/sonde"
)

const origine = "https://acces.exemple.test"

func nouvelle() (*sonde.Sonde, [32]byte) {
	h := sha256.Sum256([]byte("configuration"))
	return sonde.Nouvelle(&sonde.Etat{Origines: []string{origine}, Empreinte: h, Version: "1.0.0"}), h
}

func appel(s *sonde.Sonde, methode, chemin, org string, en ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(methode, chemin, nil)
	if org != "" {
		r.Header.Set("Origin", org)
	}
	for i := 0; i+1 < len(en); i += 2 {
		r.Header.Set(en[i], en[i+1])
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

// CLI-17 : l'origine d'amorçage obtient la réponse et le jeton lié à la configuration signée.
func TestOrigineAutorisee(t *testing.T) {
	s, h := nouvelle()
	w := appel(s, "GET", "/sonde?defi=abcdefgh12345678", origine)
	if w.Code != 200 || w.Header().Get("Access-Control-Allow-Origin") != origine || w.Header().Get("Vary") == "" {
		t.Fatalf("réponse : %d %v", w.Code, w.Header())
	}
	var r struct {
		Actif bool
		Jeton string
		Defi  string
	}
	_ = json.Unmarshal(w.Body.Bytes(), &r)
	if !r.Actif || r.Defi != "abcdefgh12345678" || r.Jeton != sonde.Jeton(h, origine, "abcdefgh12345678") {
		t.Errorf("corps : %s", w.Body.String())
	}
	if sonde.Jeton(h, "https://autre.test", "abcdefgh12345678") == r.Jeton {
		t.Error("le jeton ne dépend pas de l'origine")
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Error("réponse de sonde mise en cache")
	}
}

// E-35 : aucun autre site ne peut détecter le client : 403 sans corps ni en-tête CORS.
func TestOrigineEtrangere(t *testing.T) {
	s, _ := nouvelle()
	for _, org := range []string{"", "https://autre.test", "https://acces.exemple.test.evil.test", "http://acces.exemple.test", "null", origine + "/", "https://ACCES.exemple.test"} {
		for _, m := range []string{"GET", "OPTIONS"} {
			w := appel(s, m, "/sonde?defi=abcdefgh12345678", org, "Access-Control-Request-Private-Network", "true")
			if w.Code != 403 || w.Body.Len() > 1 || w.Header().Get("Access-Control-Allow-Origin") != "" || w.Header().Get("Access-Control-Allow-Private-Network") != "" {
				t.Errorf("%s origine %q : %d %q %v", m, org, w.Code, w.Body.String(), w.Header())
			}
		}
	}
}

// CLI-17 : restrictions d'accès au réseau local des navigateurs : le préalable porte Allow-Private-Network, et
// seulement à la demande du navigateur.
func TestPrealableReseauPrive(t *testing.T) {
	s, _ := nouvelle()
	w := appel(s, "OPTIONS", "/sonde", origine, "Access-Control-Request-Private-Network", "true", "Access-Control-Request-Method", "GET")
	if w.Code != 204 || w.Header().Get("Access-Control-Allow-Private-Network") != "true" || w.Header().Get("Access-Control-Allow-Origin") != origine ||
		w.Header().Get("Access-Control-Allow-Methods") != "GET" {
		t.Errorf("préalable : %d %v", w.Code, w.Header())
	}
	w = appel(s, "OPTIONS", "/sonde", origine)
	if w.Header().Get("Access-Control-Allow-Private-Network") != "" {
		t.Error("Allow-Private-Network sans demande")
	}
}

func TestRequetesInvalides(t *testing.T) {
	s, _ := nouvelle()
	if w := appel(s, "GET", "/sonde", origine); w.Code != 400 {
		t.Errorf("sans défi : %d", w.Code)
	}
	if w := appel(s, "GET", "/sonde?defi=%3Cscript%3E", origine); w.Code != 400 {
		t.Errorf("défi invalide : %d", w.Code)
	}
	if w := appel(s, "POST", "/sonde?defi=abcdefgh12345678", origine); w.Code != 405 {
		t.Errorf("POST : %d", w.Code)
	}
	if w := appel(s, "GET", "/autre", origine); w.Code != 403 {
		t.Errorf("autre chemin : %d", w.Code)
	}
}

// CLI-14 : la sonde n'écoute que sur une adresse de bouclage.
func TestSondeBouclage(t *testing.T) {
	s, _ := nouvelle()
	for _, a := range []string{"0.0.0.0:47053", "192.168.0.2:47053", "[::]:47053", "x:1"} {
		if _, err := sonde.Serveur(a, s); err == nil {
			t.Errorf("%s accepté", a)
		}
	}
	if _, err := sonde.Serveur("127.0.53.1:47053", s); err != nil {
		t.Error(err)
	}
	_ = http.StatusOK
}

// Le rechargement de la configuration change les origines autorisées.
func TestRechargementOrigines(t *testing.T) {
	s, h := nouvelle()
	s.Remplacer(&sonde.Etat{Origines: []string{"https://nouveau.test"}, Empreinte: h})
	if w := appel(s, "GET", "/sonde?defi=abcdefgh12345678", origine); w.Code != 403 {
		t.Error("ancienne origine toujours acceptée")
	}
	if w := appel(s, "GET", "/sonde?defi=abcdefgh12345678", "https://nouveau.test"); w.Code != 200 {
		t.Error("nouvelle origine refusée")
	}
}
