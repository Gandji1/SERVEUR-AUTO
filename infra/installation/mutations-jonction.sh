#!/usr/bin/env bash
# h54 — mutations de la jonction d'une machine à une grille en service (code de jonction, placement incrémental, admission,
# retrait ; DAT-09, CLU-09, CLU-04, INV-04, INV-06, ENG-10, ENG-08). Chaque mutation injecte UN défaut (une ou deux
# substitutions exactes), lance les essais qui le gardent, exige qu'ils ÉCHOUENT, puis restaure le fichier d'origine (toujours).
# Une mutation « survivante » (essais verts) ou inapplicable fait sortir le script en erreur. Aucun essai n'est modifié.
# Usage : SOUVERAIN_AGENT=h54 bash infra/installation/mutations-jonction.sh [filtre]   (≈ 30 s par mutation)
# shellcheck disable=SC2016
set -euo pipefail
cd "$(dirname "$0")/../.." || exit 1
CONF="${VITEST_CONF:-/home/user/SERVEUR-AUTO/build/vitest.local.ts}"
filtre="${1:-}"
survivantes=0
journal=$(mktemp)

# mutation <id> <fichier> <ancien> <nouveau> [<ancien2> <nouveau2>] -- <essais...>
mutation() {
  local id="$1" f="$2" ancien="$3" nouveau="$4" a2="" n2=""
  shift 4
  if [ "$1" != -- ]; then a2="$1"; n2="$2"; shift 2; fi
  shift
  [[ -n "$filtre" && "$id" != *"$filtre"* ]] && return 0
  cp "$f" "$f.orig"
  # shellcheck disable=SC2064
  trap "mv -f '$f.orig' '$f' 2>/dev/null" RETURN
  if ! python3 - "$f" "$ancien" "$nouveau" "$a2" "$n2" <<'PY'; then
import sys
f, a, n, a2, n2 = sys.argv[1:6]
s = open(f, encoding='utf8').read()
for x, y in ((a, n), (a2, n2)):
    if not x:
        continue
    if s.count(x) != 1:
        sys.exit(f"motif trouvé {s.count(x)} fois (attendu 1) : {x[:70]}")
    s = s.replace(x, y)
open(f, 'w', encoding='utf8').write(s)
PY
    echo "ERREUR $id : mutation non applicable"
    survivantes=$((survivantes + 1))
    return 0
  fi
  if npx vitest run -c "$CONF" "$@" >"$journal" 2>&1; then
    echo "SURVIVANTE $id (les essais restent verts)"
    survivantes=$((survivantes + 1))
  else
    echo "TUÉE       $id ($(grep -cE '^ *(×|FAIL)' "$journal") échec(s))"
  fi
}

PYJ=infra/installation/lib/jonction.py
SHJ=infra/installation/jonction.sh
T=tests/infra/installation-jonction.test.ts
mutation J1-trois-zones-abaissees-a-deux "$PYJ" 'if genre == "objets" and len(zones) < 3:' 'if genre == "objets" and len(zones) < 2:' -- "$T"
mutation J2-trois-machines-abaissees-a-zero "$PYJ" '        if len(serveurs) < n:
            erreurs.append(' '        if len(serveurs) < 0:
            erreurs.append(' -- "$T"
mutation J3-secret-accepte-dans-le-code "$PYJ" 'and RE_SECRET.search(json.dumps(v)):' 'and False:' -- "$T"
mutation J4-expiration-ignoree "$PYJ" 'if charge["exp"] <= now:' 'if False:' -- "$T"
mutation J5-mac-ignore "$PYJ" 'if cle_code is not None and not hmac.compare_digest(' 'if False and not hmac.compare_digest(' -- "$T"
mutation J6-retrait-sous-trois-copies-accepte "$PYJ" '    return erreurs


# --- Ligne de commande' '    return []


# --- Ligne de commande' -- "$T"
mutation J7-serveur-controle-joignable "$PYJ" 'ROLES_JOIGNABLES = ROLES_K8S + ROLES_NATIFS' 'ROLES_JOIGNABLES = ROLES_K8S + ROLES_NATIFS + ("serveur-controle",)' 'if r == "serveur-controle":
            raise Refus(E_CODE' 'if False:
            raise Refus(E_CODE' -- "$T"
mutation J8-telephones-majoritaires-acceptes "$PYJ" 'if natifs and len(natifs) > len(serveurs_objets):' 'if False:' -- "$T"
mutation J9-changement-de-zone-en-silence "$PYJ" 'if existante["zone"] and existante["zone"] != zone:' 'if False:' -- "$T"
mutation J10-code-reutilisable-sans-limite "$PYJ" 'if len(e["machines"]) >= e["usages_max"]:' 'if False:' -- "$T"
mutation J11-code-revoque-accepte "$PYJ" '        if e["etat"] == "revoque":
            raise Refus(E_CODE, f"code {ident} révoqué' '        if False:
            raise Refus(E_CODE, f"code {ident} révoqué' -- "$T"
mutation J12-zone-declaree-non-comparee-au-registre "$PYJ" 'if zone != e["zone"]:' 'if False:' -- "$T"
mutation J13-roles-hors-code-acceptes "$PYJ" '        if hors:' '        if False:' -- "$T"
mutation J14-fiche-hors-zone-du-code-acceptee "$PYJ" 'if charge is not None and f.get("zone") != charge["zone"]:' 'if False:' -- "$T"
mutation J15-duree-de-code-non-bornee "$PYJ" 'if n < DUREE_MIN or n > DUREE_MAX:' 'if False:' -- "$T"
mutation J16-capacite-non-exigee "$PYJ" 'and not RE_CAP.match(str(f.get("capacite", ""))):' 'and False:' -- "$T"
mutation J17-machine-hors-service-comptee-vivante "$PYJ" 'if x["pret"]]' 'if True]' -- "$T"
mutation J18-recopie-non-attendue "$SHJ" 'jonction_attendre "recopie des données de $nom (Garage)" "$attente" garage_recopie_terminee' 'true' -- "$T"
mutation J19-jeton-ecrit-au-journal "$SHJ" 'jeton k3s $tokid"' 'jeton k3s $tok"' -- "$T"
mutation J20-secret-lisible-par-tous "$SHJ" '    umask 077
    {' '    umask 022
    {' 'chmod 0600 "$dest"' 'chmod 0644 "$dest"' -- "$T"
mutation J21-refus-du-registre-ignore "$SHJ" '|| { c=$?; audit "admission de $nom REFUSÉE (code $jid)"; exit "$c"; }' '|| true' -- "$T"
mutation J22-noeud-non-admis-admis "$SHJ" '[ "$admis" = oui ] ||' '[ "$admis" = oui ] || [ 1 = 1 ] ||' -- "$T"
mutation J23-secret-dans-le-depot-accepte "$SHJ" '"$DEPOT"/*) die "$E_USAGE" "le fichier de secrets $f est dans le dépôt' '"/nulle-part"/*) die "$E_USAGE" "le fichier de secrets $f est dans le dépôt' -- "$T"
mutation J24-instances-reduites-au-rejeu "infra/installation/roles/stockage-objets.sh" 'if [[ "$vivantes" =~ ^[0-9]+$ ]] && [ "$vivantes" -gt "$instances" ]; then' 'if false; then' -- "$T"
mutation J25-facteur-de-replication-egal-aux-instances "infra/installation/lib/rendu.py" 'f"replication_factor = {facteur or repliques}", t)' 'f"replication_factor = {repliques}", t)' 'if t2 == t and f"replication_factor = {facteur or repliques}" not in t:' 'if t2 == t and f"replication_factor = {repliques}" not in t:' -- "$T"

rm -f "$journal"
if [ "$survivantes" -gt 0 ]; then
  echo "$survivantes mutation(s) survivante(s) ou inapplicable(s)"
  exit 1
fi
echo "toutes les mutations sont tuées ; fichiers restaurés"
