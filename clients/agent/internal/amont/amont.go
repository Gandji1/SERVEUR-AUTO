// Package amont : l'acheminement des requêtes admises vers les points de résolution de la configuration signée.
//
// Ordre (CLI-12, CLI-15, INV-08) :
//  1. points « mondial » : DNS sur HTTPS (RFC 8484) authentifié (TLS vérifié, empreinte de clé épinglée si la
//     configuration en donne une) ;
//  2. sans réseau mondial : points « local » de la configuration, puis résolveurs du réseau local (DNS-14).
//
// Seuls les noms des extensions arrivent ici (dnsd les filtre) ; rien n'est journalisé ni mis en cache.
package amont

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"souverainnet/clients/agent/internal/config"
)

// Transport échange une requête DNS contre une réponse.
type Transport interface {
	Echanger(ctx context.Context, requete []byte) ([]byte, error)
}

// DoH : DNS sur HTTPS, méthode POST (RFC 8484).
type DoH struct {
	URL    string
	Client *http.Client
}

// NouveauClientHTTP fabrique un client qui n'emploie JAMAIS de mandataire (aucun trafic détourné), ne garde aucun
// témoin, ne suit aucune redirection, et ne joint que les hôtes autorisés (CLI-07, CLI-13).
func NouveauClientHTTP(racines *x509.CertPool, spki []string, autorises func(hote string) bool) *http.Client {
	pins := map[string]bool{}
	for _, s := range spki {
		pins[s] = true
	}
	d := &net.Dialer{Timeout: 3 * time.Second}
	tr := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, reseau, adresse string) (net.Conn, error) {
			h, _, err := net.SplitHostPort(adresse)
			if err != nil || (autorises != nil && !autorises(h)) {
				return nil, fmt.Errorf("hôte non autorisé par la configuration")
			}
			return d.DialContext(ctx, reseau, adresse)
		},
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			RootCAs:    racines,
			VerifyConnection: func(cs tls.ConnectionState) error {
				if len(pins) == 0 {
					return nil
				}
				for _, c := range cs.PeerCertificates {
					h := sha256.Sum256(c.RawSubjectPublicKeyInfo)
					if pins[hex.EncodeToString(h[:])] {
						return nil
					}
				}
				return errors.New("empreinte de clé du point de résolution inattendue")
			},
		},
		TLSHandshakeTimeout:   3 * time.Second,
		ResponseHeaderTimeout: 4 * time.Second,
		MaxIdleConns:          2,
		IdleConnTimeout:       30 * time.Second,
		DisableCompression:    true,
	}
	return &http.Client{
		Transport:     tr,
		Timeout:       8 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// Echanger envoie la requête avec l'identifiant 0 (RFC 8484 §4.1) ; l'appelant restaure l'identifiant.
func (d DoH) Echanger(ctx context.Context, req []byte) ([]byte, error) {
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, d.URL, bytes.NewReader(req))
	if err != nil {
		return nil, err
	}
	r.Header.Set("Content-Type", "application/dns-message")
	r.Header.Set("Accept", "application/dns-message")
	r.Header.Set("User-Agent", "souverain-agent") // ni version ni identifiant (CLI-13)
	resp, err := d.Client.Do(r)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK || !strings.HasPrefix(resp.Header.Get("Content-Type"), "application/dns-message") {
		return nil, fmt.Errorf("point de résolution : réponse %d", resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 65535))
}

// UDP interroge un résolveur du réseau local en DNS classique (UDP, puis TCP si tronqué). Employé seulement pour
// les noms des extensions, vers les résolveurs que l'appareil utilisait déjà.
type UDP struct{ Adresse string }

func (u UDP) Echanger(ctx context.Context, req []byte) ([]byte, error) {
	var d net.Dialer
	c, err := d.DialContext(ctx, "udp", u.Adresse)
	if err != nil {
		return nil, err
	}
	defer func() { _ = c.Close() }()
	if dl, ok := ctx.Deadline(); ok {
		_ = c.SetDeadline(dl)
	}
	if _, err = c.Write(req); err != nil {
		return nil, err
	}
	buf := make([]byte, 4096)
	n, err := c.Read(buf)
	if err != nil {
		return nil, err
	}
	rep := buf[:n]
	if len(rep) >= 4 && rep[2]&0x02 != 0 { // TC : réessai en TCP
		return u.tcp(ctx, req)
	}
	return rep, nil
}

func (u UDP) tcp(ctx context.Context, req []byte) ([]byte, error) {
	var d net.Dialer
	c, err := d.DialContext(ctx, "tcp", u.Adresse)
	if err != nil {
		return nil, err
	}
	defer func() { _ = c.Close() }()
	if dl, ok := ctx.Deadline(); ok {
		_ = c.SetDeadline(dl)
	}
	out := make([]byte, 2, 2+len(req))
	binary.BigEndian.PutUint16(out, uint16(len(req)))
	if _, err = c.Write(append(out, req...)); err != nil {
		return nil, err
	}
	var l [2]byte
	if _, err = io.ReadFull(c, l[:]); err != nil {
		return nil, err
	}
	rep := make([]byte, binary.BigEndian.Uint16(l[:]))
	_, err = io.ReadFull(c, rep)
	return rep, err
}

// Points est la liste ordonnée des points d'une portée, construite depuis la configuration.
type Points struct {
	Mondiaux []Transport
	Locaux   []Transport
}

// Fabrique construit les transports de la configuration.
func Fabrique(c *config.Configuration, client func(p config.Point) *http.Client) Points {
	var r Points
	for _, p := range c.Resolveurs {
		t := DoH{URL: p.URL, Client: client(p)}
		if p.Portee == "mondial" {
			r.Mondiaux = append(r.Mondiaux, t)
		} else {
			r.Locaux = append(r.Locaux, t)
		}
	}
	return r
}

// Chaine applique l'ordre de repli. Elle est sûre pour des appels concurrents.
type Chaine struct {
	Points        func() Points
	ResolveursLAN func() []string // résolveurs du réseau local, rendus à chaque panne mondiale
	Maintenant    func() time.Time
	Pause         time.Duration // durée pendant laquelle le réseau mondial est tenu pour absent après une panne

	mu      sync.Mutex
	panne   time.Time
	dernier int
}

// ErrAucunPoint : aucun point n'a répondu.
var ErrAucunPoint = errors.New("aucun point de résolution n'a répondu")

func (c *Chaine) maintenant() time.Time {
	if c.Maintenant != nil {
		return c.Maintenant()
	}
	return time.Now()
}

// Resoudre rend la réponse à req, identifiant du client restauré.
func (c *Chaine) Resoudre(ctx context.Context, req []byte) ([]byte, error) {
	if len(req) < 12 {
		return nil, errors.New("requête trop courte")
	}
	idClient := [2]byte{req[0], req[1]}
	pts := c.Points()

	c.mu.Lock()
	enPanne := !c.panne.IsZero() && c.maintenant().Sub(c.panne) < c.pause()
	debut := c.dernier
	c.mu.Unlock()

	if !enPanne && len(pts.Mondiaux) > 0 {
		for k := range pts.Mondiaux {
			i := (debut + k) % len(pts.Mondiaux)
			rep, err := echange(ctx, pts.Mondiaux[i], req, idClient, true)
			if err == nil {
				c.mu.Lock()
				c.dernier, c.panne = i, time.Time{}
				c.mu.Unlock()
				return rep, nil
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
		}
		c.mu.Lock()
		c.panne = c.maintenant()
		c.mu.Unlock()
	}
	// Sans réseau mondial (INV-08, CLI-15) : points locaux de la configuration, puis résolveurs du réseau local.
	for _, t := range pts.Locaux {
		if rep, err := echange(ctx, t, req, idClient, true); err == nil {
			return rep, nil
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	if c.ResolveursLAN != nil {
		for _, a := range c.ResolveursLAN() {
			if rep, err := echange(ctx, UDP{Adresse: a}, req, idClient, false); err == nil {
				return rep, nil
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
		}
	}
	return nil, ErrAucunPoint
}

func (c *Chaine) pause() time.Duration {
	if c.Pause > 0 {
		return c.Pause
	}
	return 30 * time.Second
}

// echange interroge un transport avec un délai propre, contrôle la réponse et rend l'identifiant du client.
// idZero : identifiant 0 en DoH ; sinon identifiant aléatoire (anti-usurpation en UDP clair).
func echange(ctx context.Context, t Transport, req []byte, idClient [2]byte, idZero bool) ([]byte, error) {
	ctx, annuler := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer annuler()
	envoi := append([]byte(nil), req...)
	envoi[0], envoi[1] = 0, 0
	if !idZero {
		_, _ = rand.Read(envoi[:2])
	}
	rep, err := t.Echanger(ctx, envoi)
	if err != nil {
		return nil, err
	}
	if err := verifierReponse(envoi, rep); err != nil {
		return nil, err
	}
	if rep[3]&0x0F == 2 { // SERVFAIL : ce point est en défaut, le suivant peut répondre
		return nil, errors.New("point de résolution en échec")
	}
	rep = append([]byte(nil), rep...)
	rep[0], rep[1] = idClient[0], idClient[1]
	return rep, nil
}

// verifierReponse : c'est une réponse, à NOTRE requête (identifiant et question identiques).
func verifierReponse(req, rep []byte) error {
	if len(rep) < 12 || rep[2]&0x80 == 0 || rep[0] != req[0] || rep[1] != req[1] {
		return errors.New("réponse invalide")
	}
	if rep[4] != 0 || rep[5] != 1 {
		return errors.New("réponse sans la question")
	}
	// La question de la réponse doit être celle de la requête (comparaison insensible à la casse).
	fin := questionFin(req)
	if fin < 0 || len(rep) < fin || !strings.EqualFold(string(req[12:fin]), string(rep[12:fin])) {
		return errors.New("question de la réponse différente")
	}
	return nil
}

func questionFin(m []byte) int {
	i := 12
	for i < len(m) {
		n := int(m[i])
		i++
		if n == 0 {
			if i+4 > len(m) {
				return -1
			}
			return i + 4
		}
		if n&0xC0 != 0 {
			return -1
		}
		i += n
	}
	return -1
}

// URLHote rend l'hôte d'une URL de point (pour la liste d'hôtes autorisés).
func URLHote(s string) string {
	u, err := url.Parse(s)
	if err != nil {
		return ""
	}
	return u.Hostname()
}
