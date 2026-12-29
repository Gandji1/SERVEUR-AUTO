package publier

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

// APP-17, CLI-30 : le choix « hors connexion » — valeurs lisibles, refus clairs, rien d'envoyé sans choix.
func TestCorpsHorsConnexion(t *testing.T) {
	c, err := CorpsHorsConnexion("", nil, 0)
	if err != nil || c != nil {
		t.Fatalf("sans choix, rien n'est envoyé : %v %v", c, err)
	}
	for _, m := range ModesHorsConnexion {
		if _, err := CorpsHorsConnexion(m, nil, 0); err != nil {
			t.Fatalf("mode %s : %v", m, err)
		}
	}
	c, err = CorpsHorsConnexion("lecture_ecriture_differee", []string{"/a", "/b/*"}, 7)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(c, map[string]any{"mode": "lecture_ecriture_differee", "routes": []string{"/a", "/b/*"}, "quotaMb": 7}) {
		t.Fatalf("corps inattendu : %v", c)
	}
	for _, mauvais := range []struct {
		mode   string
		routes []string
		quota  int
	}{
		{"toujours", nil, 0},
		{"", []string{"/a"}, 0},
		{"", nil, 5},
		{"desactive", []string{"/a"}, 0},
		{"desactive", nil, 5},
		{"lecture", nil, -1},
		{"lecture", nil, 1025},
	} {
		if _, err := CorpsHorsConnexion(mauvais.mode, mauvais.routes, mauvais.quota); err == nil {
			t.Fatalf("refus attendu pour %+v", mauvais)
		}
	}
}

// APP-17 : le choix est joint à la demande de déploiement, et seulement s'il est donné.
func TestDeployerJointLeChoix(t *testing.T) {
	var corps []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/actions/construire") {
			io.WriteString(w, `{"etat":"PRETE"}`)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/actions/deployer") {
			var c map[string]any
			json.NewDecoder(r.Body).Decode(&c)
			corps = append(corps, c)
			w.WriteHeader(202)
			io.WriteString(w, `{"tacheId":"t","etat":"EN_FILE"}`)
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()
	o := &Options{API: srv.URL + "/api/v1", Jeton: "j", Organisation: "o", Nature: "code", Application: "app-1", Deployer: true}
	if err := Suite(context.Background(), o, "dep-1"); err != nil {
		t.Fatal(err)
	}
	if _, present := corps[0]["horsConnexion"]; present {
		t.Fatal("aucun choix donné : rien ne doit être envoyé (le manifeste reste tel qu'écrit)")
	}
	o.HorsConnexion, o.HorsConnexionRoutes, o.HorsConnexionQuotaMo = "lecture", []string{"/"}, 12
	if err := Suite(context.Background(), o, "dep-1"); err != nil {
		t.Fatal(err)
	}
	hc, _ := corps[1]["horsConnexion"].(map[string]any)
	if hc["mode"] != "lecture" || hc["quotaMb"] != float64(12) {
		t.Fatalf("choix non joint : %v", corps[1])
	}
	o.HorsConnexion = "toujours"
	if err := Suite(context.Background(), o, "dep-1"); err == nil {
		t.Fatal("un mode inconnu doit être refusé avant l'envoi")
	}
	if len(corps) != 2 {
		t.Fatal("un choix refusé ne doit rien envoyer")
	}
}
