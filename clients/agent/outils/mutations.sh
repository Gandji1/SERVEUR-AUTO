#!/usr/bin/env bash
# Mutations : chaque ligne casse UNE règle du client ; au moins un essai Go doit devenir rouge, puis le fichier est
# restauré tel quel. Travaille sur une copie temporaire du module : le dépôt n'est jamais touché.
# Usage : bash clients/agent/outils/mutations.sh        (code 0 : toutes les mutations ont été détectées)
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

muter 01 "le résolveur local accepte n'importe quel nom (CLI-06, INV-02)" internal/dnsd/serveur.go \
  'if _, ok := e.Extensions[q.Extension()]; !ok {' 'if _, ok := e.Extensions[q.Extension()]; !ok && false {' ./internal/dnsd ./cmd/souverain-agent
muter 02 "le résolveur accepte une adresse d'écoute hors bouclage (CLI-14)" internal/dnsd/serveur.go \
  'if !ap.Addr().IsLoopback() {' 'if false {' ./internal/dnsd
muter 03 "la signature de la configuration n'est plus exigée (CLI-12, SEC-11)" internal/magasin/magasin.go \
  'if _, err := signature.Verifier(contenu, signatures, confiance); err != nil {' 'if _, err := signature.Verifier(contenu, signatures, confiance); false && err != nil {' ./internal/magasin
muter 04 "une configuration plus ancienne est acceptée (retour en arrière, CLI-12)" internal/magasin/magasin.go \
  'if nouvelle.Serie <= courante.Serie {' 'if false && nouvelle.Serie <= courante.Serie {' ./internal/magasin
muter 05 "une version révoquée est acceptée (CLI-11)" internal/maj/maj.go \
  'if slices.Contains(tous, man.VersionAgent) {' 'if false && slices.Contains(tous, man.VersionAgent) {' ./internal/maj ./cmd/souverain-agent
muter 06 "une version plus ancienne que la courante est acceptée (CLI-11)" internal/maj/maj.go \
  'if v.Compare(courante) <= 0 {' 'if v.Compare(courante) < -1000 {' ./internal/maj ./cmd/souverain-agent
muter 07 "un manifeste rejoué (série ≤ connue) est accepté (CLI-11)" internal/maj/maj.go \
  'if man.Serie <= e.SerieMax {' 'if false && man.Serie <= e.SerieMax {' ./internal/maj ./cmd/souverain-agent
muter 08 "la signature du paquet de mise à jour n'est plus exigée (CLI-11)" internal/maj/maj.go \
  'if _, err := signature.Verifier(octets, signatures, cles); err != nil {' 'if _, err := signature.Verifier(octets, signatures, cles); false && err != nil {' ./internal/maj ./cmd/souverain-agent
muter 09 "la sonde répond à toute origine (CLI-17)" internal/sonde/sonde.go \
  '|| !slices.Contains(e.Origines, origine)' '|| (!slices.Contains(e.Origines, origine) && false)' ./internal/sonde
muter 10 "le magasin de certificats est régénéré AVANT la suppression du certificat (CLI-16)" internal/systeme/plan.go \
  'AnnulationFinale: true, ' '' ./internal/systeme
muter 11 "un fichier préexistant n'est pas restauré au retrait (CLI-16)" internal/systeme/moteur.go \
  'if sha(f.Chemin) != f.SHA256 {' 'if false {' ./internal/systeme ./cmd/souverain-agent
muter 12 "la borne d'une activité par heure est supprimée (CLI-08)" internal/config/amorcage.go \
  'if a.IntervalleHeures < IntervalleMinHeures || a.IntervalleHeures > 168 {' 'if a.IntervalleHeures > 168 {' ./internal/config ./cmd/souverain-agent
muter 13 "le repli sur le résolveur du réseau local est supprimé (CLI-15, INV-08)" internal/amont/amont.go \
  'if c.ResolveursLAN != nil {' 'if false {' ./internal/amont ./cmd/souverain-agent
muter 14 "l'amorçage accepte une adresse d'écoute hors bouclage (CLI-14)" internal/config/amorcage.go \
  'if err != nil || !ip.IsLoopback() {' 'if err != nil || (!ip.IsLoopback() && false) {' ./internal/config

echo "mutations : $total, survivantes ou inapplicables : $survivantes"
[ "$survivantes" -eq 0 ]
