package publier

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// APP-03 : quatre formes d'entrée, une archive — dossier, archive, fichiers simples ; liens symboliques refusés.
func TestPreparerDossierArchiveFichiers(t *testing.T) {
	d := t.TempDir()
	os.MkdirAll(filepath.Join(d, "src", "sous"), 0o755)
	os.WriteFile(filepath.Join(d, "Dockerfile"), []byte("FROM scratch\n"), 0o644)
	os.WriteFile(filepath.Join(d, "src", "sous", "a.txt"), []byte("a"), 0o644)
	os.MkdirAll(filepath.Join(d, ".git"), 0o755)
	os.WriteFile(filepath.Join(d, ".git", "config"), []byte("x"), 0o644)
	p, err := Preparer([]string{d}, "code", []string{".git"})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Nettoyer()
	if p.Format != "tar.gz" || !p.Temporaire {
		t.Fatalf("format %s", p.Format)
	}
	noms := lireNoms(t, p.Chemin)
	if strings.Join(noms, ",") != "Dockerfile,src/,src/sous/,src/sous/a.txt" {
		t.Fatalf("noms inattendus : %v", noms)
	}
	// Fichiers simples : par leur nom de base.
	f2 := filepath.Join(t.TempDir(), "index.php")
	os.WriteFile(f2, []byte("<?php"), 0o644)
	p2, err := Preparer([]string{filepath.Join(d, "Dockerfile"), f2}, "code", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer p2.Nettoyer()
	if strings.Join(lireNoms(t, p2.Chemin), ",") != "Dockerfile,index.php" {
		t.Fatal("fichiers simples")
	}
	// Archive existante : telle quelle, jamais supprimée.
	p3, err := Preparer([]string{p.Chemin}, "code", nil)
	if err != nil || p3.Temporaire || p3.Chemin != p.Chemin || p3.SHA256 != p.SHA256 {
		t.Fatalf("archive : %v %+v", err, p3)
	}
	// Base : un fichier sql ; refus d'un dossier.
	sql := filepath.Join(t.TempDir(), "export.sql.gz")
	os.WriteFile(sql, []byte("x"), 0o644)
	pb, err := Preparer([]string{sql}, "base", nil)
	if err != nil || pb.Format != "sql.gz" {
		t.Fatalf("base : %v", err)
	}
	if _, err := Preparer([]string{d}, "base", nil); err == nil {
		t.Fatal("une base ne se dépose pas en dossier")
	}
}

func TestLienSymboliqueRefuse(t *testing.T) {
	d := t.TempDir()
	os.WriteFile(filepath.Join(d, "a"), []byte("a"), 0o644)
	if err := os.Symlink("/etc/passwd", filepath.Join(d, "lien")); err != nil {
		t.Skip("liens non pris en charge")
	}
	if _, err := Preparer([]string{d}, "code", nil); err == nil || !strings.Contains(err.Error(), "lien symbolique") {
		t.Fatalf("lien accepté : %v", err)
	}
}

func lireNoms(t *testing.T, chemin string) []string {
	f, _ := os.Open(chemin)
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	tr := tar.NewReader(gz)
	var n []string
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		n = append(n, h.Name)
	}
	sort.Strings(n)
	return n
}

// Plateforme simulée : dépôt multipartie avec reprise.
type plateforme struct {
	mu        sync.Mutex
	partie    int64
	taille    int64
	parts     map[int][]byte
	echouer   map[int]int // part → nombre d'échecs restants (500)
	envois    []int
	finalise  bool
	verifie   bool
	declarees int
}

func (p *plateforme) serveur(t *testing.T) *httptest.Server {
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		defer p.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "PUT" && strings.HasPrefix(r.URL.Path, "/s3/"):
			n, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/s3/"))
			if p.echouer[n] > 0 {
				p.echouer[n]--
				w.WriteHeader(500)
				return
			}
			b, _ := io.ReadAll(r.Body)
			if int64(len(b)) != r.ContentLength {
				w.WriteHeader(400)
				return
			}
			p.parts[n] = b
			p.envois = append(p.envois, n)
		case r.URL.Path == "/api/v1/depots-sources" && r.Method == "POST":
			if r.Header.Get("Authorization") != "Bearer jeton" || r.Header.Get("Idempotency-Key") == "" {
				w.WriteHeader(401)
				return
			}
			var c map[string]any
			json.NewDecoder(r.Body).Decode(&c)
			p.taille = int64(c["taille"].(float64))
			n := int((p.taille + p.partie - 1) / p.partie)
			var deposees []int
			for k := range p.parts {
				deposees = append(deposees, k)
			}
			sort.Ints(deposees)
			json.NewEncoder(w).Encode(map[string]any{"id": "dep-1", "etat": "DEMANDE", "parties": n, "partieOctets": p.partie, "partiesDeposees": deposees})
		case strings.HasSuffix(r.URL.Path, "/parts/urls"):
			var c struct{ Numeros []int }
			json.NewDecoder(r.Body).Decode(&c)
			var out []map[string]any
			for _, n := range c.Numeros {
				t := p.partie
				if int64(n)*p.partie > p.taille {
					t = p.taille - int64(n-1)*p.partie
				}
				out = append(out, map[string]any{"numero": n, "taille": t, "url": fmt.Sprintf("%s/s3/%d", srv.URL, n)})
			}
			json.NewEncoder(w).Encode(map[string]any{"parts": out})
		case strings.HasSuffix(r.URL.Path, "/parts") && r.Method == "POST":
			var c struct {
				Parts []struct{ Numero int }
			}
			json.NewDecoder(r.Body).Decode(&c)
			p.declarees = len(c.Parts)
			var manq []int
			for _, e := range c.Parts {
				if _, ok := p.parts[e.Numero]; !ok {
					manq = append(manq, e.Numero)
				}
			}
			json.NewEncoder(w).Encode(map[string]any{"declarees": len(c.Parts) - len(manq), "manquantes": manq})
		case strings.HasSuffix(r.URL.Path, "/actions/finaliser"):
			p.finalise = true
			json.NewEncoder(w).Encode(map[string]any{"id": "dep-1", "etat": "ENVOYE"})
		case strings.HasSuffix(r.URL.Path, "/actions/verifier"):
			p.verifie = true
			json.NewEncoder(w).Encode(map[string]any{"id": "dep-1", "etat": "VERIFIE"})
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func fichierDe(t *testing.T, n int) (string, string) {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i * 7)
	}
	f := filepath.Join(t.TempDir(), "gros.tar")
	os.WriteFile(f, b, 0o644)
	h := sha256.Sum256(b)
	return f, hex.EncodeToString(h[:])
}

// APP-03 : l'envoi reprend où il s'est arrêté — seules les parts manquantes sont renvoyées ; la mauvaise taille est refusée.
func TestPublierReprise(t *testing.T) {
	f, somme := fichierDe(t, 10_500) // 11 parts de 1000 octets, la dernière de 500
	pf := &plateforme{partie: 1000, parts: map[int][]byte{}, echouer: map[int]int{7: 99}}
	srv := pf.serveur(t)
	o := &Options{API: srv.URL + "/api/v1", Jeton: "jeton", Organisation: "o", Nature: "code", Essais: 2, PauseEntreEssa: time.Millisecond, Parallele: 3}
	p, err := Preparer([]string{f}, "code", nil)
	if err != nil {
		t.Fatal(err)
	}
	if p.SHA256 != somme {
		t.Fatal("somme du paquet")
	}
	// Première tentative : la part 7 échoue toujours → erreur, les autres parts sont restées.
	if _, err := Publier(context.Background(), o, p); err == nil || !strings.Contains(err.Error(), "part 7") {
		t.Fatalf("erreur attendue sur la part 7 : %v", err)
	}
	if pf.finalise {
		t.Fatal("finalisé avec une part manquante")
	}
	deposees := len(pf.parts)
	// Reprise : le serveur annonce les parts déjà là ; on ne renvoie que les manquantes.
	pf.echouer = map[int]int{}
	pf.envois = nil
	id, err := Publier(context.Background(), o, p)
	if err != nil || id != "dep-1" {
		t.Fatalf("reprise : %v", err)
	}
	if len(pf.envois) != 11-deposees {
		t.Fatalf("parts renvoyées %d, attendu %d", len(pf.envois), 11-deposees)
	}
	for _, n := range pf.envois {
		if n < 1 || n > 11 {
			t.Fatalf("part %d hors plan", n)
		}
	}
	if !pf.finalise || !pf.verifie || len(pf.parts) != 11 {
		t.Fatalf("parcours incomplet : finalise=%v verifie=%v parts=%d", pf.finalise, pf.verifie, len(pf.parts))
	}
	// Les octets reçus, assemblés, sont ceux du fichier.
	var tout []byte
	for n := 1; n <= 11; n++ {
		tout = append(tout, pf.parts[n]...)
	}
	h := sha256.Sum256(tout)
	if hex.EncodeToString(h[:]) != somme {
		t.Fatal("octets reçus différents du fichier")
	}
}

// APP-03 : sans jeton valable, la plateforme refuse et l'erreur le dit.
func TestPublierRefus(t *testing.T) {
	f, _ := fichierDe(t, 100)
	pf := &plateforme{partie: 1000, parts: map[int][]byte{}}
	srv := pf.serveur(t)
	o := &Options{API: srv.URL + "/api/v1", Jeton: "mauvais", Organisation: "o", Nature: "code"}
	p, _ := Preparer([]string{f}, "code", nil)
	if _, err := Publier(context.Background(), o, p); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("refus attendu : %v", err)
	}
}
