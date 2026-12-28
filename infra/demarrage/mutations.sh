#!/usr/bin/env bash
# T3-08 — mutations du démarrage à froid et du déverrouillage (AUT-02, AUT-04 à AUT-07, CLU-20, E-04, E-05).
# Chaque mutation injecte UN défaut dans une copie de travail du module, lance les essais, exige qu'ils ÉCHOUENT, puis restaure le
# fichier d'origine (toujours, même sur interruption). Une mutation « survivante » (essais verts) fait sortir le script en erreur.
# Usage : SOUVERAIN_AGENT=h23 bash infra/demarrage/mutations.sh [filtre]   (aucune écriture hors des deux modules, restaurés)
set -u
cd "$(dirname "$0")/../.."
CONF="${VITEST_CONF:-/home/user/SERVEUR-AUTO/build/vitest.local.ts}"
DF=apps/api/src/domaine/demarrage-froid.ts
DV=apps/api/src/domaine/deverrouillage.ts
TESTS_DF=(tests/integration/demarrage-froid.test.ts)
TESTS_DV=(tests/infra/deverrouillage.test.ts tests/integration/demarrage-froid.test.ts)
filtre="${1:-}"
survivantes=0

# mutation <id> <fichier> <ancien> <nouveau> <essais...>
mutation() {
  local id="$1" f="$2" ancien="$3" nouveau="$4"; shift 4
  [[ -n "$filtre" && "$id" != *"$filtre"* ]] && return 0
  cp "$f" "$f.orig"
  trap 'mv -f "$f.orig" "$f" 2>/dev/null' RETURN
  if ! python3 - "$f" "$ancien" "$nouveau" <<'PY'
import sys
f, a, n = sys.argv[1:4]
s = open(f, encoding='utf8').read()
if s.count(a) != 1:
    sys.exit(f"motif trouvé {s.count(a)} fois (attendu 1) : {a[:70]}")
open(f, 'w', encoding='utf8').write(s.replace(a, n))
PY
  then echo "ERREUR $id : mutation non applicable"; survivantes=$((survivantes + 1)); return 0; fi
  if npx vitest run -c "$CONF" "$@" >/tmp/mutation-$$.log 2>&1; then
    echo "SURVIVANTE $id (les essais restent verts)"; survivantes=$((survivantes + 1))
  else
    echo "TUÉE       $id ($(grep -cE '^ *(×|FAIL)' /tmp/mutation-$$.log) échec(s))"
  fi
}

mutation M1-dependances-ignorees "$DF" "if (!deps_.every((e) => e === 'en_service')) continue;" "" "${TESTS_DF[@]}"
mutation M2-etalement-supprime "$DF" "if (attente > 0) await p.pause(attente);" "" "${TESTS_DF[@]}"
mutation M3-chronometre-non-pose "$DF" "if (debutMs === null && niveau === 0) {" "if (debutMs === null && niveau === 0 && !debutMs) { debutMs = null; } if (false) {" "${TESTS_DF[@]}"
mutation M4-relance-illimitee "$DF" "if (u.tentatives + 1 >= TENTATIVES_MAX) {" "if (u.tentatives + 1 >= 99) {" "${TESTS_DF[@]}"
mutation M5-energie-ignoree "$DF" "niveau === 2 ? false : classe === null || p.prioritaire(classe) || niveau === 0" "true" "${TESTS_DF[@]}"
mutation M6-or-a-95-pourcent "$DF" "const requis = classe === 'or' ? 100 : CIBLE_POURCENT;" "const requis = CIBLE_POURCENT;" "${TESTS_DF[@]}"
mutation M7-cible-31-minutes "$DF" "export const CIBLE_PARTIELLE_MS = 30 * 60_000;" "export const CIBLE_PARTIELLE_MS = 31 * 60_000;" "${TESTS_DF[@]}"
mutation M8-regime-froid-non-ouvert "$DF" "await signalerRetourEnergie(pool, o.region, o.auteur, deps);" "" "${TESTS_DF[@]}"
mutation M9-plan-de-controle-ignore "$DF" "if (planDeControleMs === null || planDeControleMs > CIBLE_PARTIELLE_MS) motifs.push('PLAN_DE_CONTROLE_EN_30_MIN');" "" "${TESTS_DF[@]}"
mutation M10-bloque-non-propage "$DF" "if (deps_.some((e) => e === 'echec' || e === 'bloque')) {" "if (false) {" "${TESTS_DF[@]}"
mutation M11-politique-plate-admise "$DV" "if (ouvre(p, toutesDispos(tangs, false))) v.push('OUVRE_SANS_TPM');" "" "${TESTS_DV[@]}"
mutation M12-pcr-ignore "$DV" "const conformes =" "const conformes = true || " "${TESTS_DV[@]}"
mutation M13-tang-hors-gestion "$DV" "const tang = c.surReseauGestion ? c.tangEnMarche : [];" "const tang = c.tangEnMarche;" "${TESTS_DV[@]}"
mutation M14-repli-deux-parts "$DV" "xs.size < REPLI_SEUIL ||" "xs.size < 2 ||" "${TESTS_DV[@]}"
mutation M15-repli-non-journalise "$DV" "'INSERT INTO deverrouillage_repli (noeud, auteur, parts_presentees) VALUES (\$1, \$2, \$3)'" "'SELECT \$1::text, \$2::text, \$3::int'" "${TESTS_DV[@]}"
mutation M16-renouvellement-sans-application "$DV" "await appliquer(passphrase);" "" "${TESTS_DV[@]}"
mutation M17-tous-les-pcr "$DV" "const registres = [...new Set(tpmsDe(p).flatMap((t) => numeros(t.pcr_ids)))];" "const registres = Object.keys(c.pcrScelles).map(Number);" "${TESTS_DV[@]}"
mutation M18-tpm-facultatif "$DV" "const tpmOk = c.tpmPresent && c.demarrageSecurise && conformes;" "const tpmOk = true;" "${TESTS_DV[@]}"
mutation M19-pin-nue-fermee "$DV" "p.t === undefined
      ? parts(p.pins).length" "p.t === undefined
      ? Number.POSITIVE_INFINITY" "${TESTS_DV[@]}"
mutation M20-repli-non-renouvele "$DV" "UPDATE deverrouillage_repli SET renouvele_le = now() WHERE noeud = \$1 AND renouvele_le IS NULL" "SELECT 1 WHERE \$1::text IS NULL" "${TESTS_DV[@]}"

# Mutations rejouées sur la grappe k3d partagée (lentes : ~4 min chacune, sous flock) : GRAPPE=1 bash infra/demarrage/mutations.sh
if [[ "${GRAPPE:-0}" == "1" ]]; then
  mutation_grappe() {
    local id="$1" f="$2" ancien="$3" nouveau="$4"
    [[ -n "$filtre" && "$id" != *"$filtre"* ]] && return 0
    cp "$f" "$f.orig"
    trap 'mv -f "$f.orig" "$f" 2>/dev/null' RETURN
    python3 - "$f" "$ancien" "$nouveau" <<'PY' || { echo "ERREUR $id : mutation non applicable"; survivantes=$((survivantes + 1)); return 0; }
import sys
f, a, n = sys.argv[1:4]
s = open(f, encoding='utf8').read()
if s.count(a) != 1:
    sys.exit(f"motif trouvé {s.count(a)} fois (attendu 1) : {a[:70]}")
open(f, 'w', encoding='utf8').write(s.replace(a, n))
PY
    if SOUVERAIN_TOURS=1 flock /tmp/grappe.lock npx vitest run -c "$CONF" tests/grappe/demarrage-froid.test.ts >/tmp/mutation-grappe-$$.log 2>&1; then
      echo "SURVIVANTE $id (grappe : essai vert)"; survivantes=$((survivantes + 1))
    else
      echo "TUÉE       $id (grappe : $(grep -E 'AssertionError|Error:' /tmp/mutation-grappe-$$.log | head -1 | cut -c1-140))"
    fi
  }
  mutation_grappe G1-etalement-supprime "$DF" "if (attente > 0) await p.pause(attente);" ""
  mutation_grappe G2-energie-ignoree "$DF" "niveau === 2 ? false : classe === null || p.prioritaire(classe) || niveau === 0" "true"
  rm -f /tmp/mutation-grappe-$$.log
fi
rm -f /tmp/mutation-$$.log
echo "mutations survivantes ou inapplicables : $survivantes"
exit $((survivantes > 0))
