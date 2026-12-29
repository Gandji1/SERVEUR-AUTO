#!/usr/bin/env bash
# T6-01 (h32) — mutations du placement multi-machines et des rôles de données (CLU-09, DAT-01, DAT-06, DAT-09, DAT-15, INF-17, CLU-04,
# INV-04, INV-06). Chaque mutation injecte UN défaut dans le fichier, lance les essais qui le gardent, exige qu'ils ÉCHOUENT, puis
# restaure le fichier d'origine (toujours, même sur interruption). Une mutation « survivante » (essais verts) fait sortir le script en
# erreur. Aucun essai n'est modifié ni affaibli ; seuls les fichiers de l'installateur sont touchés, puis restaurés.
# Usage : SOUVERAIN_AGENT=h32 bash infra/installation/mutations.sh [filtre]   (≈ 1 min par mutation)
# shellcheck disable=SC2016
set -euo pipefail
cd "$(dirname "$0")/../.." || exit 1
CONF="${VITEST_CONF:-/home/user/SERVEUR-AUTO/build/vitest.local.ts}"
INV=infra/installation/lib/inventaire.py
DON=infra/installation/lib/donnees.sh
filtre="${1:-}"
survivantes=0
journal=$(mktemp)

# mutation <id> <fichier> <ancien> <nouveau> <essais...>
mutation() {
  local id="$1" f="$2" ancien="$3" nouveau="$4"
  shift 4
  [[ -n "$filtre" && "$id" != *"$filtre"* ]] && return 0
  cp "$f" "$f.orig"
  # shellcheck disable=SC2064
  trap "mv -f '$f.orig' '$f' 2>/dev/null" RETURN
  if ! python3 - "$f" "$ancien" "$nouveau" <<'PY'; then
import sys
f, a, n = sys.argv[1:4]
s = open(f, encoding='utf8').read()
if s.count(a) != 1:
    sys.exit(f"motif trouvé {s.count(a)} fois (attendu 1) : {a[:70]}")
open(f, 'w', encoding='utf8').write(s.replace(a, n))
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

T=tests/infra/installation-donnees.test.ts
mutation M1-quorum-a-deux "$INV" "REPLIQUES_TDR = 3" "REPLIQUES_TDR = 2" "$T"
mutation M2-une-seule-machine-admise "$INV" "if len(porteurs) == 1:" "if len(porteurs) == 99:" "$T"
mutation M3-moins-de-porteuses-que-de-repliques "$INV" "elif len(porteurs) < n:" "elif len(porteurs) < 0:" "$T"
mutation M4-garage-a-deux-zones "$INV" "len(zones) < 3" "len(zones) < 2" "$T"
mutation M5-plages-dhcp-chevauchantes "$INV" "not (fin < d2 or debut > f2)" "False" "$T"
mutation M6-role-de-grappe-hors-serveur-de-controle "$INV" 'if "serveur-controle" not in m["roles"]:' "if False:" "$T"
mutation M7-classe-or-a-une-instance "$INV" '"or": 3' '"or": 1' "$T"
mutation M8-un-nombre-pair-de-membres-admis "$INV" "if n != REPLIQUES_TDR:" "if False:" "$T"
mutation M9-un-seul-noeud-de-travail-pour-or "$INV" "if len(travail) < besoin:" "if False:" "$T"
mutation M10-meme-partition-pour-deux-usages "$INV" 'p["local"].rstrip("/") == p["blocs"].rstrip("/")' 'False' "$T"
mutation M11-noeud-non-pret-accepte "$DON" '[ "$etat" = True ] ||' '[ "$etat" = True ] || [ 1 = 1 ] ||' "$T"
mutation M12-noeud-non-admis-accepte "$DON" '*" souverain.internal/non-admis "*) die' '*" souverain.internal/non-admis-x "*) die' "$T"
mutation M13-repliques-non-confinees-aux-porteuses infra/installation/lib/rendu.py 'spec.setdefault("affinity", {}).setdefault("nodeSelector", {}).update(selecteur(genre))' 'pass' "$T"
mutation M14-destruction-sans-confirmation infra/installation/desinstaller.sh '[ "$CONFIRMER" = 1 ] ||' '[ "$CONFIRMER" = 1 ] || [ 1 = 1 ] ||' "$T"
mutation M15-racine-acceptee-comme-partition infra/installation/preflight.sh 'elif [ -n "$racine_dev" ] && [ "$dev" = "$racine_dev" ]; then' 'elif false; then' "$T"

# Rôles complémentaires (T6-01, h43) : supervision, pki, site-sauvegarde, antivirus, falco, proxy-sortie, gvisor.
C=tests/infra/installation-roles-complementaires.test.ts
R=infra/installation/roles
COMP=infra/installation/lib/complements.sh
mutation C1-squid-sans-version-accepte "$COMP" 'if [ -z "$v" ]; then' 'if false; then' "$C"
mutation C2-gvisor-hors-liste-du-moa "$COMP" 'SECTIONS_A_FIGER_MOA=" squid gvisor "' 'SECTIONS_A_FIGER_MOA=" squid "' "$C"
mutation C3-installer-ne-controle-plus-les-sections infra/installation/installer.sh 'controler_section "$s" >/dev/null' 'true' "$C"
mutation C4-pki-intermediaire-sans-contrainte-accepte "$R/pki.sh" "grep -q critical ||" "true ||" "$C"
mutation C5-pki-chaine-non-verifiee "$R/pki.sh" 'openssl verify -CAfile "$racine" "$cert" >/dev/null 2>&1 ||' 'true ||' "$C"
mutation C6-clamd-ecoute-partout "$R/antivirus.sh" '-e CLAMD_CONF_TCPAddr=$AV_ECOUTE' '-e CLAMD_CONF_TCPAddr=0.0.0.0' "$C"
mutation C7-antivirus-sans-miroir-met-a-jour-quand-meme "$R/antivirus.sh" 'local mise_a_jour="-e CLAMAV_NO_FRESHCLAMD=true"' 'local mise_a_jour=""' "$C"
mutation C8-falco-regles-non-validees "$R/falco.sh" 'falco -V /regles/regles-souverainnet.yaml >/dev/null 2>&1 ||' 'true ||' "$C"
mutation C9-falco-privilegie "$R/falco.sh" '"--cap-drop=ALL --cap-add=BPF' '"--privileged --cap-add=BPF' "$C"
mutation C10-garage-replique-a-trois "$R/site-sauvegarde.sh" 'replication_factor = 1' 'replication_factor = 3' "$C"
mutation C11-restic-absent-ignore "$R/site-sauvegarde.sh" 'die "$E_PREREQUIS" "restic absent' 'journal ALERTE "restic absent' "$C"
mutation C12-prometheus-ecoute-partout "$R/supervision.sh" '--web.listen-address=127.0.0.1:9090' '--web.listen-address=0.0.0.0:9090' "$C"
mutation C13-grafana-acces-anonyme "$R/supervision.sh" 'GF_AUTH_ANONYMOUS_ENABLED=false' 'GF_AUTH_ANONYMOUS_ENABLED=true' "$C"
mutation C14-site-de-sauvegarde-dans-la-grappe "$INV" 'if roles & {"serveur-controle", "noeud-travail"}:' 'if False:' "$C"
mutation C15-proxy-sortie-sans-plateforme "$INV" 'if "proxy-sortie" in roles and "plateforme" not in roles:' 'if False:' "$C"
mutation C16-ordre-pki-apres-plateforme "$INV" '    "pki",
    "site-sauvegarde",' '    "site-sauvegarde",
    "pki",' "$C"

rm -f "$journal"
if [ "$survivantes" -gt 0 ]; then
  echo "$survivantes mutation(s) survivante(s) ou inapplicable(s)"
  exit 1
fi
echo "toutes les mutations sont tuées ; fichiers restaurés"
