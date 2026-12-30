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

# Nœud de stockage Android (h49, noeud-stockage-android) : INV-06, DAT-09, INV-04, ENG-01, ENG-08, ENG-10. Les essais sont filtrés (-t) sur ceux qui gardent la règle.
AND=tests/infra/installation-android.test.ts
ALIB=infra/installation/lib/android.sh
AFIC=infra/installation/lib/android-fiche.sh
mutation A1-capacite-superieure-au-libre-acceptee "$ALIB" '[ "$voulu" -le "$effectif" ] ||' 'true ||' "$AND" -t 'capacité déclarée supérieure'
mutation A2-somme-du-binaire-non-verifiee "$ALIB" 'if [ "$reel" != "$somme" ]; then' 'if false; then' "$AND" -t 'somme fausse'
mutation A3-donnees-hors-de-la-carte "$ALIB" "android_donnees() { printf '%s/garage/data' \"\$(android_chemin \"\$INV_ANDROID_CARTE\")\"; }" "android_donnees() { printf '%s/garage/data' \"\$(chemin /var/lib/souverain/android)\"; }" "$AND" -t 'poser — binaire figé'
mutation A4-secret-rpc-recopie-dans-la-configuration "$ALIB" 'rpc_secret_file = "$SECRETS/garage-rpc"' 'rpc_secret = "$(cat "$SECRETS/garage-rpc")"' "$AND" -t 'poser — binaire figé'
mutation A5-refus-32-bits-retire "$ALIB" 'armv7* | armv8l | armv6* | arm | i?86) die' 'armv7x | armv8x | armv6x | armx | i?86x) die' "$AND" -t 'architecture 32 bits'
mutation A6-espace-utilisateur-32-bits-accepte "$ALIB" '[ "$bits" = 64 ] ||' 'true ||' "$AND" -t 'x86_64 et architecture inconnue'
mutation A7-binaire-arm64-sans-section-accepte-comme-ordinaire infra/installation/lib/complements.sh 'SECTIONS_A_FIGER_MOA=" squid gvisor garage-android "' 'SECTIONS_A_FIGER_MOA=" squid gvisor "' "$AND" -t 'sans section'
mutation A8-carte-absente-non-detectee "$ALIB" '[ -d "$(android_chemin "$volume")" ] ||' 'true ||' "$AND" -t 'carte mémoire absente'
mutation A9-secret-rpc-genere-au-lieu-d-etre-fourni "$ALIB" 'secret_fourni garage-rpc "secret RPC' 'secret_local garage-rpc 32 hex >/dev/null; : "secret RPC' "$AND" -t 'sans le secret RPC'
mutation A10-disposition-d-un-noeud-isole "$ALIB" '[ "${version:-0}" -ge 1 ] 2>/dev/null; do' 'true; do' "$AND" -t 'disposition isolée refusée'
mutation A11-purge-des-donnees-sans-confirmation "$ALIB" 'if [ "${PURGER:-0}" = 1 ]; then' 'if true; then' "$AND" -t 'désinstaller garde'
mutation A12-carte-etrangere-acceptee-au-demarrage "$ALIB" "if ! cmp -s '\$marque' '\$(chemin \"\$A_CARTE_ID\")' 2>/dev/null; then" 'if false; then' "$AND" -t 'démarrage refusé si la carte'
mutation A13-en-tete-elf-arm64-non-controle "$ALIB" 'if [ "$machine" != "$ANDROID_ELF_ATTENDU" ]; then' 'if false; then' "$AND" -t 'ELF arm64'
mutation A14-capacite-posee-differente-de-la-declaree "$ALIB" 'layout assign "$id" -z "$INV_ANDROID_ZONE" -c "$INV_ANDROID_CAPACITE"' 'layout assign "$id" -z "$INV_ANDROID_ZONE" -c 1G' "$AND" -t 'poser — binaire figé'
mutation A15-android-majoritaires-acceptes "$INV" 'if len(androids) > len(serveurs):' 'if False:' "$AND" -t 'majoritaires'
mutation A16-carte-interne-acceptee "$INV" 'CARTES_INTERNES = ("/storage/emulated", "/storage/self")' 'CARTES_INTERNES = ("/storage/x", "/storage/y")' "$AND" -t 'stockage interne'
mutation A17-redemarrage-a-chaque-passage "$ALIB" 'if android_vivant && [ "$courant" = "$empreinte" ]; then' 'if false; then' "$AND" -t 'deux exécutions'
mutation A18-validateur-shell-android-majoritaires "$AFIC" '[ "$androids" -le "$serveurs" ] ||' 'true ||' "$AND" -t 'validateur shell refuse'
mutation A19-android-sans-grappe-d-objets-accepte "$INV" 'if not any("stockage-objets" in m["roles"] for m in machines) or "objets" not in inv.get("donnees", {}):' 'if False:' "$AND" -t "aucune grappe d'objets"
mutation A20-android-avec-k3s-accepte "$INV" 'if autres:' 'if False:' "$AND" -t 'avec k3s'

# Nœuds de stockage sur postes d'administrateurs (h51, noeud-stockage-poste-linux, -windows, -macos) : INV-06, DAT-09, INV-04, ENG-01, ENG-08, ENG-10.
PT=tests/infra/installation-poste.test.ts
PLIB=infra/installation/lib/poste.sh
PFIC=infra/installation/lib/poste-fiche.sh
PMAC=infra/installation/lib/poste-macos.sh
PPS=infra/livraison/installer-noeud-windows.ps1
mutation P1-capacite-superieure-au-libre-acceptee "$PLIB" '[ "$voulu" -le "$effectif" ] ||' 'true ||' "$PT" -t 'capacité déclarée supérieure'
mutation P2-somme-du-binaire-non-verifiee "$PLIB" 'if [ "$reel" != "$somme" ]; then' 'if false; then' "$PT" -t 'somme fausse'
mutation P3-donnees-hors-du-dossier-declare "$PLIB" "poste_donnees() { printf '%s/garage/data' \"\$(poste_dossier_local)\"; }" "poste_donnees() { printf '%s/garage/data' \"\$(chemin /var/lib/souverain/poste)\"; }" "$PT" -t 'poser — binaire figé'
mutation P4-secret-rpc-recopie-dans-la-configuration "$PLIB" 'rpc_secret_file = "$SECRETS/garage-rpc"' 'rpc_secret = "$(cat "$SECRETS/garage-rpc")"' "$PT" -t 'poser — binaire figé'
mutation P5-moteur-macos-absent-accepte "$PMAC" '*" ${INV_MACOS_MOTEUR:-} "*) [ -n "${INV_MACOS_MOTEUR:-}" ] && return 0 ;;' '*) return 0 ;;' "$PT" -t 'moteur'
mutation P6-moteur-autre-que-colima-accepte "$PMAC" 'MACOS_MOTEURS_RECONNUS="colima"' 'MACOS_MOTEURS_RECONNUS="colima lima docker-desktop conteneur-apple podman Colima colima2"' "$PT" -t 'non reconnu'
mutation P7-refus-32-bits-retire "$PLIB" 'armv7* | armv8l | armv6* | arm | i?86) return 1 ;;' 'armv7x | armv8x | armv6x | armx | i?86x) return 1 ;;' "$PT" -t 'architecture 32 bits'
mutation P8-dossier-absent-non-detecte "$PLIB" '[ -d "$d" ] || die "$E_PREFLIGHT" "dossier de données absent' 'true || die "$E_PREFLIGHT" "dossier de données absent' "$PT" -t 'dossier de données absent'
mutation P9-dossier-du-systeme-accepte-par-le-role "$PLIB" ' /dev /etc /lib /lib32' ' /dev /lib /lib32' "$PT" -t 'dossier du système'
mutation P10-lien-vers-dossier-systeme-non-resolu "$PLIB" 'reel=$(cd "$d" 2>/dev/null && pwd -P)' 'reel=$(cd "$d" 2>/dev/null && pwd -L)' "$PT" -t 'lien vers'
mutation P11-disque-etranger-accepte-au-demarrage "$PLIB" "if ! cmp -s '\$marque' '\$(chemin \"\$P_DISQUE_ID\")' 2>/dev/null; then" 'if false; then' "$PT" -t "démarrage refusé si le dossier"
mutation P12-capacite-posee-differente-de-la-declaree "$PLIB" 'layout assign "$id" -z "$INV_POSTE_ZONE" -c "$INV_POSTE_CAPACITE"' 'layout assign "$id" -z "$INV_POSTE_ZONE" -c 1G' "$PT" -t 'poser — binaire figé'
mutation P13-appareils-majoritaires-acceptes "$INV" 'if len(androids) <= len(serveurs) and len(androids) + len(postes) > len(serveurs):' 'if False:' "$PT" -t 'majoritaires'
mutation P14-validateur-shell-appareils-majoritaires "$PFIC" '[ "$appareils" -le "$serveurs" ] ||' 'true ||' "$PT" -t 'validateur shell refuse'
mutation P15-poste-avec-k3s-accepte "$INV" 'if roles_en_trop:' 'if False:' "$PT" -t 'avec k3s'
mutation P16-poste-sans-grappe-d-objets-accepte "$INV" 'if not grappe_objets:' 'if False:' "$PT" -t "aucune grappe d'objets"
mutation P17-disposition-d-un-noeud-isole "$PLIB" '[ "${version:-0}" -ge 1 ] 2>/dev/null; do' 'true; do' "$PT" -t 'disposition isolée refusée'
mutation P18-purge-des-donnees-sans-confirmation "$PLIB" 'if [ "${PURGER:-0}" = 1 ]; then' 'if true; then' "$PT" -t 'desinstaller garde'
mutation P19-redemarrage-a-chaque-passage "$PLIB" 'if poste_vivant && [ "$courant" = "$empreinte" ]; then' 'if false; then' "$PT" -t 'deux exécutions'
mutation P20-secret-rpc-genere-au-lieu-d-etre-fourni "$PLIB" 'secret_fourni garage-rpc "secret RPC' 'secret_local garage-rpc 32 hex >/dev/null; : "secret RPC' "$PT" -t 'sans le secret RPC'
mutation P21-wsl1-accepte "$PLIB" "grep -qi 'WSL2'" "grep -qi 'icrosoft'" "$PT" -t 'hors WSL'
mutation P22-disque-windows-absent-non-detecte "$PLIB" '[ -d "$(poste_dossier_local_lecteur)" ] ||' 'true ||' "$PT" -t 'disque Windows absent'
mutation P23-simulation-powershell-sans-effet-retiree "$PPS" "if (\$Commande -eq 'simuler') { \$Simuler = \$true }" "if (\$false) { \$Simuler = \$true }" "$PT" -t 'Simuler complet'
mutation P24-wsl2-absent-non-refuse "$PPS" 'Fail 8 "WSL2 est absent' 'Alerte "WSL2 est absent' "$PT" -t 'refus nets annoncés'
mutation P25-colima-absent-non-refuse "$PMAC" 'command -v "$c" >/dev/null 2>&1 || die "$E_PREREQUIS" "$c est absent de ce Mac' 'true || die "$E_PREREQUIS" "$c est absent de ce Mac' "$PT" -t 'Colima ou Lima absent'
mutation P26-version-differente-de-la-grappe-acceptee "$PLIB" '[ "$v" = "$vg" ] || die "$E_VERSION" "$section $v' 'true || die "$E_VERSION" "$section $v' "$PT" -t 'version du binaire de poste'
mutation P27-secret-dans-le-depot "$PMAC" 'MACOS_PROFIL=souverain' 'MACOS_PROFIL=souverain # cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' "$PT" -t 'aucun secret ni valeur réelle'
mutation P28-lien-colima-secret-en-argument "$PMAC" '--secret-rpc /dev/stdin "$@" <"$MACOS_SECRET"' '--secret-rpc "$(cat "$MACOS_SECRET")" "$@" </dev/null' "$PT" -t 'le secret traverse'

rm -f "$journal"
if [ "$survivantes" -gt 0 ]; then
  echo "$survivantes mutation(s) survivante(s) ou inapplicable(s)"
  exit 1
fi
echo "toutes les mutations sont tuées ; fichiers restaurés"
