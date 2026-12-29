#!/usr/bin/env bash
# Mutations du repli et de l'installation administrée (T4-06) : chaque ligne casse UNE règle du client ; au moins un essai Go doit devenir rouge, puis le fichier est
# restauré tel quel. Travaille sur une copie temporaire du module : le dépôt n'est jamais touché.
# Usage : bash clients/agent/outils/mutations-repli.sh        (code 0 : toutes les mutations ont été détectées)
set -u
SOURCE=$(cd "$(dirname "$0")/.." && pwd)
export GOTOOLCHAIN=local CGO_ENABLED=0
SAUVE=$(mktemp -d)
# Les mutations s'appliquent à une COPIE du module : le dépôt n'est jamais modifié, même pendant d'autres essais.
COPIE=$(mktemp -d)
cp -r "$SOURCE"/. "$COPIE"/
cd "$COPIE" || exit 2
FICHIER_COURANT=""
restaurer() { [ -n "$FICHIER_COURANT" ] && [ -f "$SAUVE/copie" ] && cp "$SAUVE/copie" "$FICHIER_COURANT"; return 0; }
trap 'restaurer; rm -rf "$SAUVE" "$COPIE"' EXIT INT TERM

survivantes=0
total=0
# muter <identifiant> <règle> <fichier> <ancien> <nouveau> <paquets Go...>
muter() {
  local id=$1 regle=$2 fichier=$3 ancien=$4 nouveau=$5
  shift 5
  total=$((total + 1))
  cp "$fichier" "$SAUVE/copie"
  FICHIER_COURANT=$fichier
  if ! python3 -I - "$fichier" "$ancien" "$nouveau" <<'PY'
import sys
f, a, n = sys.argv[1:4]
s = open(f, encoding='utf-8').read()
if s.count(a) != 1:
    sys.exit(f"motif trouvé {s.count(a)} fois dans {f} (attendu : une seule) : {a}")
open(f, 'w', encoding='utf-8').write(s.replace(a, n))
PY
  then
    echo "M$id ERREUR : mutation non applicable ($regle)"; restaurer; FICHIER_COURANT=""; survivantes=$((survivantes + 1)); return
  fi
  local sortie rouges
  sortie=$(go test -count=1 "$@" 2>&1)
  rouges=$(printf '%s\n' "$sortie" | grep -E '^(--- FAIL|FAIL|[^ ]*\.go:[0-9]+:[0-9]+:.*(undefined|declared and not used))' | head -3 | tr '\n' ' ')
  restaurer
  FICHIER_COURANT=""
  if printf '%s\n' "$sortie" | grep -q '\[build failed\]'; then
    echo "M$id ERREUR : la mutation ne compile pas, elle ne prouve rien ($regle)"; survivantes=$((survivantes + 1))
  elif printf '%s\n' "$sortie" | grep -q -E '^--- FAIL'; then
    echo "M$id ROUGE    $regle  <- ${rouges}"
  else
    echo "M$id SURVIVANTE $regle (aucun essai n'a échoué)"; survivantes=$((survivantes + 1))
  fi
}

muter 01 "l'étape 2 (DNS chiffré 443) est sautée (CLI-28)" internal/repli/repli.go \
  'if c.Resoudre != nil {' 'if false && c.Resoudre != nil {' ./internal/repli ./cmd/souverain-agent
muter 02 "l'ordre déclaré de CLI-28 est changé (second domaine avant le DNS chiffré)" internal/repli/repli.go \
  'var Ordre = [...]Etape{Relais, DNSChiffre443, SecondDomaine, HorsLigne}' 'var Ordre = [...]Etape{Relais, SecondDomaine, DNSChiffre443, HorsLigne}' ./internal/repli
muter 03 "le relais n'essaie que la première adresse de passerelle (CLI-21)" internal/repli/repli.go \
  'for _, p := range c.Plan.Passerelles {' 'for _, p := range c.Plan.Passerelles[:1] {' ./internal/repli ./cmd/souverain-agent
muter 04 "l'étape 1 emploie le second domaine au lieu du principal (CLI-28)" internal/repli/repli.go \
  'c.relais(ctx, Relais, c.Plan.Domaines[0], nom, res)' 'c.relais(ctx, Relais, c.Plan.Domaines[1], nom, res)' ./internal/repli ./cmd/souverain-agent
muter 05 "l'ECH fourni n'est jamais essayé (CLI-21)" internal/repli/repli.go \
  'return []bool{true, false}' 'return []bool{false}' ./internal/repli
muter 06 "une passerelle qui répond 503 est prise pour un relais (CLI-28)" internal/repli/repli.go \
  'if rep.StatusCode != attendu {' 'if false && rep.StatusCode != attendu {' ./internal/repli
muter 07 "la signature du fichier d'amorçage hors ligne n'est plus exigée (CLI-03)" internal/repli/fichier.go \
  'if _, err := signature.Verifier(b, string(sig), cles); err != nil {' 'if _, err := signature.Verifier(b, string(sig), cles); false && err != nil {' ./internal/repli ./cmd/souverain-agent
muter 08 "un fichier d'amorçage plus ancien que le dernier vu est accepté (CLI-03)" internal/repli/fichier.go \
  'if vue := serieVue(dossier); f.Serie < vue {' 'if vue := serieVue(dossier); false && f.Serie < vue {' ./internal/repli
muter 09 "un domaine d'amorçage sous une extension de l'écosystème est accepté (CLI-03, CLI-21)" internal/repli/fichier.go \
  '; sous {' '; sous && false {' ./internal/repli
muter 10 "le nom demandé à la chaîne n'est plus contrôlé (CLI-05)" internal/repli/repli.go \
  'if !nomValide(nom) {' 'if false && !nomValide(nom) {' ./internal/repli
muter 11 "l'activation silencieuse s'ouvre sans décision d'organisation (CLI-19)" cmd/souverain-agent/activation.go \
  'if *silencieux && (dec == nil || errDec != nil) {' 'if *silencieux && (dec == nil && errDec != nil) {' ./cmd/souverain-agent
muter 12 "la signature de la décision d'organisation n'est plus exigée (CLI-19, CLI-26)" internal/administre/administre.go \
  'if _, err := signature.Verifier(b, string(sig), cles); err != nil {' 'if _, err := signature.Verifier(b, string(sig), cles); false && err != nil {' ./internal/administre ./cmd/souverain-agent
muter 13 "une décision sans consentement explicite de l'organisation est acceptée (CLI-19)" internal/administre/administre.go \
  ' || !x.ConsentementOrganisation {' ' {' ./internal/administre ./cmd/souverain-agent
muter 14 "un seul domaine d'amorçage est accepté (CLI-21, AUT-16)" internal/config/repli.go \
  'if n := len(r.Domaines); n < 2 || n > domainesMax {' 'if n := len(r.Domaines); n < 1 || n > domainesMax {' ./internal/config
muter 15 "deux domaines chez le même bureau d'enregistrement sont acceptés (AUT-16)" internal/config/repli.go \
  'if len(bureaux) < 2 {' 'if len(bureaux) < 0 {' ./internal/config
muter 16 "le repli n'exige plus de point DNS chiffré sur le port 443 (CLI-28)" internal/config/repli.go \
  'if !port443 {' 'if !port443 && false {' ./internal/config
muter 17 "la commande repli accepte un nom hors des extensions signées (CLI-06, INV-02)" cmd/souverain-agent/repli.go \
  '; !ok {' '; !ok && false {' ./cmd/souverain-agent
muter 18 "les points DNS d'un autre port que 443 servent l'étape 2 (CLI-28)" internal/repli/dns.go \
  '(u.Port() != "" && u.Port() != "443")' '(u.Port() != "" && u.Port() != "443" && false)' ./internal/repli

echo "mutations : $total, survivantes ou inapplicables : $survivantes"
[ "$survivantes" -eq 0 ]
