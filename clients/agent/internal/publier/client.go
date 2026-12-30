package publier

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// Options d'une publication.
type Options struct {
	API           string // https://api.exemple/api/v1
	Jeton         string // jeton d'API : jamais en argument de ligne de commande (variable d'environnement)
	Organisation  string
	Nature        string // code | base
	Application   string // pour déployer (code) ou appliquer (base)
	Construire    bool
	Deployer      bool
	AppliquerBase bool
	NomImage      string
	Modele        string
	Migration     string // identifiant de migration jouée au déploiement
	// MigrationIncompatible : la migration n'est pas compatible avec la version précédente ; le retour arrière restaure alors la
	// sauvegarde d'avant la migration (les écritures faites entre-temps sont perdues : risque INV-04, choix explicite).
	MigrationIncompatible bool
	// HorsConnexion : choix du locataire « le site s'ouvre-t-il sans Internet ? » (APP-17, CLI-30), joint au déploiement :
	// desactive, lecture, lecture_ecriture_differee ou ilot_local. Vide : aucun choix envoyé, le manifeste reste tel qu'écrit.
	HorsConnexion        string
	HorsConnexionRoutes  []string // pages disponibles hors connexion (vide : tout le site pour un site statique)
	HorsConnexionQuotaMo int      // espace maximal sur l'appareil, en Mo (0 : défaut du serveur, 100)
	Parallele            int
	Essais               int
	AttenteBuild         time.Duration
	HTTP                 *http.Client
	Journal              io.Writer
	PauseEntreEssa       time.Duration
}

type vue struct {
	ID              string `json:"id"`
	Etat            string `json:"etat"`
	Parties         int    `json:"parties"`
	PartieOctets    int64  `json:"partieOctets"`
	PartiesDeposees []int  `json:"partiesDeposees"`
	Refus           *struct {
		Code   string `json:"code"`
		Partie int    `json:"partie"`
	} `json:"refus"`
}

type urlPart struct {
	Numero int    `json:"numero"`
	Taille int64  `json:"taille"`
	URL    string `json:"url"`
}

type erreurAPI struct {
	Statut int
	Code   string
	Detail string
}

func (e *erreurAPI) Error() string {
	return fmt.Sprintf("la plateforme refuse (%d %s) : %s", e.Statut, e.Code, e.Detail)
}

func (o *Options) client() *http.Client {
	if o.HTTP != nil {
		return o.HTTP
	}
	return &http.Client{Timeout: 0}
}

func (o *Options) log(f string, a ...any) {
	if o.Journal != nil {
		fmt.Fprintf(o.Journal, f+"\n", a...)
	}
}

func cleIdempotence() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b)
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func (o *Options) appel(ctx context.Context, methode, chemin string, corps any, sortie any) error {
	var r io.Reader
	if corps != nil {
		b, _ := json.Marshal(corps)
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, methode, strings.TrimRight(o.API, "/")+chemin, r)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+o.Jeton)
	if corps != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if methode == http.MethodPost {
		req.Header.Set("Idempotency-Key", cleIdempotence())
	}
	rep, err := o.client().Do(req)
	if err != nil {
		return err
	}
	defer rep.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(rep.Body, 4<<20))
	if rep.StatusCode >= 400 {
		var p struct {
			Code   string `json:"code"`
			Detail string `json:"detail"`
		}
		_ = json.Unmarshal(b, &p)
		return &erreurAPI{rep.StatusCode, p.Code, p.Detail}
	}
	if sortie != nil {
		return json.Unmarshal(b, sortie)
	}
	return nil
}

// Publier dépose le paquet (reprise comprise), le finalise et le vérifie ; rend l'identifiant du dépôt.
func Publier(ctx context.Context, o *Options, p *Paquet) (string, error) {
	if o.Essais == 0 {
		o.Essais = 5
	}
	if o.Parallele == 0 {
		o.Parallele = 4
	}
	var d vue
	err := o.appel(ctx, http.MethodPost, "/depots-sources", map[string]any{
		"organisationId": o.Organisation, "nature": o.Nature, "format": p.Format, "sha256": p.SHA256, "taille": p.Taille,
	}, &d)
	if err != nil {
		return "", err
	}
	o.log("dépôt %s : %d part(s) de %d octet(s), %d déjà déposée(s)", d.ID, d.Parties, d.PartieOctets, len(d.PartiesDeposees))
	if d.Etat == "DEMANDE" {
		if err := envoyerParts(ctx, o, p, &d); err != nil {
			return d.ID, err
		}
		var f vue
		if err := o.appel(ctx, http.MethodPost, "/depots-sources/"+d.ID+"/actions/finaliser", nil, &f); err != nil {
			return d.ID, err
		}
		d = f
	}
	if d.Etat == "ENVOYE" {
		var v vue
		if err := o.appel(ctx, http.MethodPost, "/depots-sources/"+d.ID+"/actions/verifier", nil, &v); err != nil {
			return d.ID, err
		}
		d = v
	}
	if d.Etat != "VERIFIE" && d.Etat != "LIE" {
		return d.ID, fmt.Errorf("dépôt %s à l'état %s : non vérifié", d.ID, d.Etat)
	}
	o.log("dépôt %s vérifié", d.ID)
	return d.ID, nil
}

func envoyerParts(ctx context.Context, o *Options, p *Paquet, d *vue) error {
	deja := map[int]bool{}
	for _, n := range d.PartiesDeposees {
		deja[n] = true
	}
	var a []int
	for n := 1; n <= d.Parties; n++ {
		if !deja[n] {
			a = append(a, n)
		}
	}
	sommes := map[int]string{}
	var mu sync.Mutex
	// Les parts déjà là sont relues pour leur somme (déclaration) ; les autres sont envoyées. Par lots de 200 URL (limite du serveur).
	sort.Ints(a)
	envoyees := 0
	for i := 0; i < len(a); i += 200 {
		fin := min(i+200, len(a))
		var u struct {
			Parts []urlPart `json:"parts"`
		}
		if err := o.appel(ctx, http.MethodPost, "/depots-sources/"+d.ID+"/parts/urls", map[string]any{"numeros": a[i:fin]}, &u); err != nil {
			return err
		}
		sem := make(chan struct{}, o.Parallele)
		var wg sync.WaitGroup
		var premiere error
		for _, up := range u.Parts {
			wg.Add(1)
			sem <- struct{}{}
			go func(up urlPart) {
				defer wg.Done()
				defer func() { <-sem }()
				s, err := envoyerPart(ctx, o, p, d.PartieOctets, up)
				mu.Lock()
				defer mu.Unlock()
				if err != nil && premiere == nil {
					premiere = err
					return
				}
				sommes[up.Numero] = s
				envoyees++
				o.log("part %d/%d envoyée (%d %%)", up.Numero, d.Parties, (len(deja)+envoyees)*100/d.Parties)
			}(up)
		}
		wg.Wait()
		if premiere != nil {
			return premiere
		}
	}
	// Déclaration : les parts envoyées ici portent leur somme ; celles d'une reprise sont déclarées sans (relues côté serveur).
	var parts []map[string]any
	for n := 1; n <= d.Parties; n++ {
		taille := d.PartieOctets
		if n == d.Parties {
			taille = p.Taille - int64(d.Parties-1)*d.PartieOctets
		}
		e := map[string]any{"numero": n, "taille": taille}
		if s, ok := sommes[n]; ok {
			e["sha256"] = s
		}
		parts = append(parts, e)
	}
	var r struct {
		Manquantes []int `json:"manquantes"`
	}
	if err := o.appel(ctx, http.MethodPost, "/depots-sources/"+d.ID+"/parts", map[string]any{"parts": parts}, &r); err != nil {
		return err
	}
	if len(r.Manquantes) > 0 {
		return fmt.Errorf("parts manquantes côté stockage : %v (relancer la même commande : l'envoi reprend)", r.Manquantes)
	}
	return nil
}

func envoyerPart(ctx context.Context, o *Options, p *Paquet, partie int64, up urlPart) (string, error) {
	f, err := openSection(p.Chemin)
	if err != nil {
		return "", err
	}
	defer f.Close()
	debut := int64(up.Numero-1) * partie
	h := sha256.New()
	if _, err := io.Copy(h, io.NewSectionReader(f, debut, up.Taille)); err != nil {
		return "", err
	}
	somme := hex.EncodeToString(h.Sum(nil))
	var dernier error
	for essai := 1; essai <= o.Essais; essai++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPut, up.URL, io.NewSectionReader(f, debut, up.Taille))
		if err != nil {
			return "", err
		}
		req.ContentLength = up.Taille
		rep, err := o.client().Do(req)
		if err == nil {
			b, _ := io.ReadAll(io.LimitReader(rep.Body, 2048))
			rep.Body.Close()
			if rep.StatusCode < 300 {
				return somme, nil
			}
			if rep.StatusCode < 500 && rep.StatusCode != 429 && rep.StatusCode != 408 {
				return "", fmt.Errorf("part %d refusée par le stockage (%d) : %s", up.Numero, rep.StatusCode, strings.TrimSpace(string(b)))
			}
			err = fmt.Errorf("stockage %d", rep.StatusCode)
		}
		dernier = err
		pause := o.PauseEntreEssa
		if pause == 0 {
			pause = time.Duration(essai) * 2 * time.Second
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(pause):
		}
	}
	return "", fmt.Errorf("part %d : %d essais sans succès (%v) ; relancer la même commande : l'envoi reprend", up.Numero, o.Essais, dernier)
}

// Suite : construction (code), déploiement (code) ou import (base), selon les options.
func Suite(ctx context.Context, o *Options, id string) error {
	if o.Nature == "base" {
		if !o.AppliquerBase {
			return nil
		}
		return o.appel(ctx, http.MethodPost, "/depots-sources/"+id+"/actions/appliquer-base", map[string]any{"applicationId": o.Application}, nil)
	}
	if !o.Construire && !o.Deployer {
		return nil
	}
	attente := o.AttenteBuild
	if attente == 0 {
		attente = 2 * time.Hour
	}
	fin := time.Now().Add(attente)
	corps := map[string]any{}
	if o.NomImage != "" {
		corps["nomImage"] = o.NomImage
	}
	if o.Modele != "" {
		corps["modele"] = o.Modele
	}
	for {
		var r struct {
			Etat     string `json:"etat"`
			Commande string `json:"commande"`
		}
		if err := o.appel(ctx, http.MethodPost, "/depots-sources/"+id+"/actions/construire", corps, &r); err != nil {
			return err
		}
		o.log("construction : %s", r.Etat)
		if r.Etat == "PRETE" {
			break
		}
		if r.Etat == "A_PUBLIER" {
			return errors.New("image construite ; la publication (analyse, signature) est à faire par l'opérateur : " + r.Commande)
		}
		if time.Now().After(fin) {
			return errors.New("construction non terminée dans le délai : relancer la même commande pour reprendre")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(5 * time.Second):
		}
	}
	if !o.Deployer {
		return nil
	}
	c := map[string]any{"applicationId": o.Application}
	if o.Migration != "" {
		c["migration"] = map[string]any{"id": o.Migration, "compatiblePrecedente": !o.MigrationIncompatible}
		if o.MigrationIncompatible {
			c["retourBase"] = "restauration"
		}
	}
	hc, err := CorpsHorsConnexion(o.HorsConnexion, o.HorsConnexionRoutes, o.HorsConnexionQuotaMo)
	if err != nil {
		return err
	}
	if hc != nil {
		c["horsConnexion"] = hc
	}
	return o.appel(ctx, http.MethodPost, "/depots-sources/"+id+"/actions/deployer", c, nil)
}

// ModesHorsConnexion : les quatre valeurs lisibles du choix (la table vers le niveau du manifeste est celle du serveur).
var ModesHorsConnexion = []string{"desactive", "lecture", "lecture_ecriture_differee", "ilot_local"}

// CorpsHorsConnexion construit le choix joint au déploiement (nil : aucun choix, rien n'est envoyé). Refus clair d'un mode inconnu,
// de pages ou d'un quota sans mode, d'un quota hors 1 à 1024 ; les motifs de pages sont jugés par le serveur (même grammaire que le manifeste).
func CorpsHorsConnexion(mode string, routes []string, quotaMo int) (map[string]any, error) {
	if mode == "" {
		if len(routes) > 0 || quotaMo != 0 {
			return nil, errors.New("-hors-connexion-routes et -hors-connexion-quota-mo demandent -hors-connexion (lecture, lecture_ecriture_differee)")
		}
		return nil, nil
	}
	connu := false
	for _, m := range ModesHorsConnexion {
		if m == mode {
			connu = true
		}
	}
	if !connu {
		return nil, fmt.Errorf("-hors-connexion : une valeur parmi %s", strings.Join(ModesHorsConnexion, ", "))
	}
	if mode == "desactive" && (len(routes) > 0 || quotaMo != 0) {
		return nil, errors.New("-hors-connexion=desactive n'accepte ni pages ni quota")
	}
	if quotaMo != 0 && (quotaMo < 1 || quotaMo > 1024) {
		return nil, errors.New("-hors-connexion-quota-mo : un entier de 1 à 1024")
	}
	c := map[string]any{"mode": mode}
	if len(routes) > 0 {
		c["routes"] = routes
	}
	if quotaMo != 0 {
		c["quotaMb"] = quotaMo
	}
	return c, nil
}
