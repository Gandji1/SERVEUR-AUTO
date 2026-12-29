// Package sonde : la sonde d'activité du client système (CLI-17, E-35).
//
// La page d'amorçage demande « le client est-il actif ? » à l'agent par une requête du navigateur vers l'adresse de
// bouclage. Les navigateurs restreignent ces accès au réseau local (contrôles d'accès au réseau privé : préalable
// OPTIONS avec Access-Control-Request-Private-Network, autorisation de l'utilisateur) : la sonde répond donc à ce
// préalable, et la page garde un lien de repli « J'ai déjà activé ».
//
// Aucun autre site ne doit pouvoir détecter le client (E-35) : une origine hors de la liste signée reçoit 403 sans
// corps ni en-tête CORS, et la réponse porte un jeton lié à la configuration signée et à l'origine.
package sonde

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/netip"
	"regexp"
	"slices"
	"sync/atomic"
)

// Etat est ce que la sonde sait : origines autorisées, empreinte de la configuration, version.
type Etat struct {
	Origines  []string
	Empreinte [32]byte // SHA-256 des octets de la configuration signée courante
	Version   string
}

// Sonde est le gestionnaire HTTP.
type Sonde struct{ etat atomic.Pointer[Etat] }

// Nouvelle crée une sonde.
func Nouvelle(e *Etat) *Sonde {
	s := &Sonde{}
	s.etat.Store(e)
	return s
}

// Remplacer change l'état (rechargement de la configuration).
func (s *Sonde) Remplacer(e *Etat) { s.etat.Store(e) }

var reDefi = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

// Jeton calcule le jeton de réponse : HMAC-SHA256(empreinte de la configuration ; origine || défi). La page, qui
// connaît la même configuration publique, peut le recalculer ; un script qui n'a pas la configuration courante ne
// le peut pas.
func Jeton(empreinte [32]byte, origine, defi string) string {
	m := hmac.New(sha256.New, empreinte[:])
	m.Write([]byte(origine))
	m.Write([]byte{0})
	m.Write([]byte(defi))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

func (s *Sonde) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	e := s.etat.Load()
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	origine := r.Header.Get("Origin")
	if r.URL.Path != "/sonde" || e == nil || origine == "" || !slices.Contains(e.Origines, origine) {
		http.Error(w, "", http.StatusForbidden) // aucun en-tête CORS : le navigateur masque la réponse
		return
	}
	h.Set("Access-Control-Allow-Origin", origine)
	h.Add("Vary", "Origin")
	switch r.Method {
	case http.MethodOptions:
		if r.Header.Get("Access-Control-Request-Private-Network") == "true" {
			h.Set("Access-Control-Allow-Private-Network", "true")
		}
		h.Set("Access-Control-Allow-Methods", "GET")
		h.Set("Access-Control-Max-Age", "600")
		w.WriteHeader(http.StatusNoContent)
	case http.MethodGet:
		defi := r.URL.Query().Get("defi")
		if !reDefi.MatchString(defi) {
			http.Error(w, "", http.StatusBadRequest)
			return
		}
		h.Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"actif": true, "version": e.Version, "defi": defi, "jeton": Jeton(e.Empreinte, origine, defi),
		})
	default:
		w.Header().Set("Allow", "GET, OPTIONS")
		http.Error(w, "", http.StatusMethodNotAllowed)
	}
}

// Serveur crée le serveur HTTP de la sonde ; adresse doit être de bouclage.
func Serveur(adresse string, s *Sonde) (*http.Server, error) {
	ap, err := netip.ParseAddrPort(adresse)
	if err != nil || !ap.Addr().IsLoopback() {
		return nil, ErrBouclage
	}
	return &http.Server{Addr: adresse, Handler: s, ReadHeaderTimeout: 3e9, MaxHeaderBytes: 8 << 10}, nil
}

// ErrBouclage : la sonde n'écoute que sur une adresse de bouclage (CLI-14).
var ErrBouclage = errBouclage("la sonde n'écoute que sur une adresse de bouclage")

type errBouclage string

func (e errBouclage) Error() string { return string(e) }
