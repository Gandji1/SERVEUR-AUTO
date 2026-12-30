#!/usr/bin/env bash
# Ajouter ou retirer une machine d'une grille EN SERVICE (docs/exploitation/ajouter-une-machine.md). Même archive, mêmes rôles :
# aucune logique de rôle n'est dupliquée (la jonction d'un nœud lance installer.sh --role noeud-travail ; Garage et Longhorn
# réutilisent lib/garage.sh et les mêmes étiquettes que les rôles stockage-objets et stockage-blocs).
#
#   jeton-jonction --zone Z --roles R[,R] [--duree 24h] [--usages 1] [--secret-vers F] [--inventaire I] [--api URL]   (serveur de contrôle)
#   jeton-jonction --liste | --revoquer ID                                                                              (serveur de contrôle)
#   joindre CODE [--fiche F] [--secret-depuis F] [--simuler] [--forcer] [--laboratoire] [--sans-preflight]                              (NOUVELLE machine)
#   admettre-machine NOM [--fiche F] [--simuler]       (serveur de contrôle : après l'approbation du nœud, pose zone, Garage, Longhorn)
#   retirer-machine NOM [--simuler] [--attente S]      (serveur de contrôle : vide puis retire, jamais sous trois copies)
#   machines [--json]                                  (serveur de contrôle : nœuds, zone, rôles, état, capacité)
# Options communes : --etat-grille FICHIER (état de la grille en JSON, essais), --simuler (n'écrit rien, sortie stable).
# Codes : 0 ok · 2 usage · 3 fiche ou placement refusé · 6 preflight refusé · 8 prérequis · 9 code refusé (expiré, falsifié, révoqué,
# secret) · 10 retrait refusé · 1 autre. Aucun secret dans le code, dans le journal ni à l'écran (ENG-10).
# NON VÉRIFIÉ : sur une grappe réelle (voir le fichier d'essai tests/infra/installation-jonction.test.ts pour ce qui est exécuté).
# shellcheck disable=SC2153
set -euo pipefail
INSTALL_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export INSTALL_DIR
# shellcheck source=lib/commun.sh
. "$INSTALL_DIR/lib/commun.sh"
# shellcheck source=lib/k3s.sh
. "$INSTALL_DIR/lib/k3s.sh"
# shellcheck source=lib/donnees.sh
. "$INSTALL_DIR/lib/donnees.sh"
# shellcheck source=lib/garage.sh
. "$INSTALL_DIR/lib/garage.sh"
E_CODE=9
E_RETRAIT=10
JONCTION_DIR=$ETAT/jonction
usage() { sed -n '2,15p' "${BASH_SOURCE[0]}" >&2; exit "$E_USAGE"; }
PY() { python3 -I "$INSTALL_DIR/lib/jonction.py" "$@"; }
maintenant() { printf '%s' "${SOUVERAIN_MAINTENANT:-$(date -u +%s)}"; }
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
ETAT_GRILLE=${SOUVERAIN_ETAT_GRILLE:-}

# Le refus d'une sous-commande Python garde son code et son message.
refus() { local c=$?; exit "$c"; }

# --- Lecture de l'état de la grille (la grille en service est l'autorité) ---------------------------------------------------
# Fichier injecté (essais) ou lecture réelle : nœuds par l'API Kubernetes, disposition et état par Garage.
jonction_lire_etat() { # → écrit $TMP/etat.json
  local sortie=$TMP/etat.json
  if [ -n "$ETAT_GRILLE" ]; then
    [ -r "$ETAT_GRILLE" ] || die "$E_USAGE" "état de la grille illisible : $ETAT_GRILLE"
    cp "$ETAT_GRILLE" "$sortie"
    return 0
  fi
  kc get --raw /readyz >/dev/null 2>&1 || die "$E_PREREQUIS" "la grappe ne répond pas : cette commande s'exécute sur un serveur de contrôle"
  kc get nodes -o json >"$TMP/noeuds.json"
  local n i id noeud pods="" opts=()
  n=$(kc -n "$NS_OBJETS" get statefulset garage -o jsonpath='{.spec.replicas}' 2>/dev/null || true)
  n=${n:-0}
  if [ "$n" -gt 0 ]; then
    garage_exec garage-0 layout show >"$TMP/layout.txt" 2>/dev/null || true
    garage_statut >"$TMP/statut.txt" 2>/dev/null || true
    i=0
    while [ "$i" -lt "$n" ]; do
      id=$(garage_id "garage-$i" || true)
      noeud=$(kc -n "$NS_OBJETS" get pod "garage-$i" -o jsonpath='{.spec.nodeName}' 2>/dev/null || true)
      [ -z "$id" ] || pods="$pods,$id=$noeud"
      i=$((i + 1))
    done
    opts=(--layout "$TMP/layout.txt" --statut "$TMP/statut.txt" --pods "${pods#,}")
  fi
  PY etat "$TMP/noeuds.json" "${opts[@]}" --instances "$n" >"$sortie" || refus
}

jonction_lire_secret() { # fichier clé → valeur (jamais affichée par le journal)
  local f=$1 k=$2 mode
  [ -r "$f" ] || die "$E_USAGE" "fichier de secrets illisible : $f"
  case "$(cd "$(dirname "$f")" && pwd)/" in
    "$DEPOT"/*) die "$E_USAGE" "le fichier de secrets $f est dans le dépôt : le déposer hors dépôt (ENG-10)" ;;
  esac
  mode=$(stat -c %a "$f")
  [ "$mode" = 600 ] || die "$E_USAGE" "fichier de secrets $f : droits $mode, 600 exigés (chmod 600)"
  awk -F= -v k="$k" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "$f"
}

jonction_k3s() { # k3s du serveur de contrôle ; SOUVERAIN_K3S désigne un autre exécutable (essais)
  if [ -n "${SOUVERAIN_K3S:-}" ]; then "$SOUVERAIN_K3S" "$@"; else "$(chemin /usr/local/bin/k3s)" "$@"; fi
}

audit() { journal AUDIT "$*"; }

# =====================================================================================================================
# jeton-jonction
# =====================================================================================================================
cmd_jeton() {
  local zone="" roles="" duree=24h usages=1 secret_vers="" inventaire=${SOUVERAIN_INVENTAIRE:-} machine="" api=${SOUVERAIN_API_GRAPPE:-} revoquer="" liste=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --zone) zone=${2:-}; shift 2 ;;
      --roles) roles=${2:-}; shift 2 ;;
      --duree) duree=${2:-}; shift 2 ;;
      --usages) usages=${2:-}; shift 2 ;;
      --secret-vers) secret_vers=${2:-}; shift 2 ;;
      --inventaire) inventaire=${2:-}; shift 2 ;;
      --machine) machine=${2:-}; shift 2 ;;
      --api) api=${2:-}; shift 2 ;;
      --revoquer) revoquer=${2:-}; shift 2 ;;
      --liste) liste=1; shift ;;
      --simuler) SIMULER=1; shift ;;
      --etat-grille) ETAT_GRILLE=${2:-}; shift 2 ;;
      *) echo "argument inconnu : $1" >&2; usage ;;
    esac
  done
  export SIMULER
  local reg=$JONCTION_DIR/registre.json
  if [ "$liste" = 1 ]; then PY registre lister "$reg" || refus; return 0; fi
  if [ -n "$revoquer" ]; then
    local jk
    [[ "$revoquer" =~ ^[0-9a-f]{12}$ ]] || die "$E_USAGE" "identifiant de code invalide : $revoquer"
    if [ "$SIMULER" = 1 ]; then journal SIMULER "révoquerait le code $revoquer (registre et jeton k3s)"; return 0; fi
    preparer_journal
    jk=$(PY registre revoquer "$reg" "$revoquer") || refus
    [ -z "$jk" ] || jonction_k3s token delete "$jk" >/dev/null 2>&1 || journal ALERTE "jeton k3s $jk non supprimé (déjà expiré ?) ; le code est révoqué dans le registre"
    audit "code de jonction $revoquer REVOQUÉ"
    return 0
  fi
  [ -n "$zone" ] && [ -n "$roles" ] || usage
  [[ "$usages" =~ ^[0-9]+$ ]] && [ "$usages" -ge 1 ] && [ "$usages" -le 50 ] || die "$E_USAGE" "--usages : entier de 1 à 50"
  local dur_s
  dur_s=$(python3 -I -c 'import sys; sys.path.insert(0,sys.argv[1]); import jonction as j
try: print(j.duree_en_secondes(sys.argv[2]))
except j.Refus as r: print(r.message, file=sys.stderr); sys.exit(r.code)' "$INSTALL_DIR/lib" "$duree") || exit "$E_USAGE"
  # Contrôles de rôle et de placement AVANT toute émission : un code n'est jamais émis pour un refus certain.
  printf '{"nom":"machine-a-venir","adresse":"192.0.2.1","interface":"eth0","zone":"%s","roles":["%s"],"capacite":"1G","dossier_donnees":"/d","dossier_blocs":"/b"}' \
    "$zone" "${roles//,/\",\"}" >"$TMP/demande-fiche.json"
  PY fiche "$TMP/demande-fiche.json" - >"$TMP/demande.json" || refus
  jonction_lire_etat
  PY ajout "$TMP/etat.json" "$TMP/demande.json" || refus
  [ -n "$inventaire" ] || die "$E_USAGE" "inventaire de la région requis (--inventaire ou SOUVERAIN_INVENTAIRE) : il porte le domaine, la région et le registre du code"
  [ -n "$machine" ] || machine=$(hostname -s)
  charger_inventaire "$inventaire" "$machine"
  [ -n "$api" ] || api="https://$INV_VIP:6443"
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "émettrait un code de jonction (zone $zone, rôles $roles, durée $duree, $usages usage(s), API $api) et son fichier de secrets 0600 hors dépôt (jeton k3s d'agent à durée limitée, clé du code) ; consignerait l'émission dans le journal d'audit"
    return 0
  fi
  preparer_journal
  mkdir -p "$JONCTION_DIR/secrets"
  chmod 0700 "$JONCTION_DIR" "$JONCTION_DIR/secrets"
  secret_local cle-jonction 32 hex >/dev/null
  local id exp ca tok tokid cle_code dest rpc=""
  id=${SOUVERAIN_ID_JETON:-$(head -c6 /dev/urandom | od -An -tx1 | tr -d ' \n')}
  exp=$(($(maintenant) + dur_s))
  ca=$(PY empreinte-ca "${SOUVERAIN_CA_FICHIER:-$(chemin /var/lib/rancher/k3s/server/tls/server-ca.crt)}") || refus
  tok=$(jonction_k3s token create --ttl "${dur_s}s") || die 1 "k3s token create a échoué : exécuter sur un serveur de contrôle"
  tokid=${tok#*::}
  tokid=${tokid%%.*}
  cle_code=$(PY cle-code --cle-maitre "$SECRETS/cle-jonction" --id "$id")
  case ",$roles," in
    *,noeud-stockage-android,* | *,noeud-stockage-poste,*) rpc=$(kc -n "$NS_OBJETS" get secret garage-secrets -o jsonpath='{.data.rpc_secret}' | base64 -d) ;;
  esac
  dest=${secret_vers:-$JONCTION_DIR/secrets/$id.secret}
  case "$(cd "$(dirname "$dest")" && pwd)/" in "$DEPOT"/*) die "$E_USAGE" "le fichier de secrets $dest est dans le dépôt (ENG-10)" ;; esac
  (
    umask 077
    {
      printf 'jeton-agent-k3s=%s\n' "$tok"
      printf 'cle-code=%s\n' "$cle_code"
      [ -z "$rpc" ] || printf 'secret-rpc-garage=%s\n' "$rpc"
    } >"$dest"
  )
  chmod 0600 "$dest"
  PY registre ajouter "$reg" "$id" "$zone" "$roles" "$exp" "$usages" "$tokid" || refus
  audit "code de jonction $id émis : zone $zone, rôles $roles, expire $(date -u -d "@$exp" +%Y-%m-%dT%H:%M:%SZ), $usages usage(s), jeton k3s $tokid"
  PY code-emettre --cle-maitre "$SECRETS/cle-jonction" --id "$id" --api "$api" --ca "$ca" --zone "$zone" --roles "$roles" --exp "$exp" \
    --region "$INV_REGION" --domaine "$INV_DOMAINE" --registre "$INV_REGISTRE" || refus
  {
    echo "Code de jonction émis (identifiant $id). Le code ci-dessus ne porte AUCUN secret : il peut passer par un message."
    echo "Part secrète (jeton k3s d'agent, clé du code) : $dest (droits 0600). La remettre à part : support amovible, saisie à la main."
    echo "Sur la nouvelle machine : ./installer joindre <code> --fiche fiche.yaml --secret-depuis <fichier de secrets>"
    echo "Révocation : ./installer jeton-jonction --revoquer $id"
  } >&2
}

# =====================================================================================================================
# joindre (sur la NOUVELLE machine)
# =====================================================================================================================
cmd_joindre() {
  local code="" fiche=${SOUVERAIN_FICHE:-fiche-machine.yaml} secret="" laboratoire=() sans_preflight=0
  FORCER=${FORCER:-0}
  while [ $# -gt 0 ]; do
    case "$1" in
      --fiche) fiche=${2:-}; shift 2 ;;
      --secret-depuis) secret=${2:-}; shift 2 ;;
      --simuler) SIMULER=1; shift ;;
      --forcer) FORCER=1; shift ;;
      --laboratoire) laboratoire+=(--laboratoire); shift ;;
      --sans-preflight) sans_preflight=1; shift ;;
      --etat-grille) ETAT_GRILLE=${2:-}; shift 2 ;;
      -*) echo "argument inconnu : $1" >&2; usage ;;
      *) [ -z "$code" ] || usage; code=$1; shift ;;
    esac
  done
  export SIMULER FORCER
  [ -n "$code" ] || usage
  command -v python3 >/dev/null || die "$E_PREREQUIS" "python3 absent"
  # 1. La part secrète : fichier 0600 hors dépôt, ou saisie interactive. Jamais dans le code, jamais affichée.
  local jeton="" cle=""
  if [ -n "$secret" ]; then
    jeton=$(jonction_lire_secret "$secret" jeton-agent-k3s)
    cle=$(jonction_lire_secret "$secret" cle-code)
  elif [ -t 0 ] && [ "$SIMULER" != 1 ]; then
    read -rsp "Jeton d'agent k3s (non affiché) : " jeton </dev/tty
    echo >&2
    read -rsp "Clé du code (non affichée) : " cle </dev/tty
    echo >&2
  elif [ "$SIMULER" != 1 ]; then
    die "$E_PREREQUIS" "part secrète absente : --secret-depuis <fichier 0600 hors dépôt> (ou saisie interactive sur un terminal)"
  fi
  # 2. Le code : forme, MAC (si la clé du code est connue), expiration, absence de secret.
  local opt=()
  if [ -n "$cle" ]; then
    printf '%s' "$cle" >"$TMP/cle-code"
    opt=(--cle-code "$TMP/cle-code")
  else
    journal ALERTE "clé du code non fournie (simulation) : le contrôle d'intégrité (MAC) du code n'est PAS vérifié"
  fi
  PY code-lire "$code" "${opt[@]}" >"$TMP/charge.json" || refus
  local id api
  id=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$TMP/charge.json")
  api=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["api"])' "$TMP/charge.json")
  # 3. La fiche contre le code (zone, rôles, jamais serveur-controle) puis l'inventaire réduit à cette machine.
  PY fiche "$fiche" "$TMP/charge.json" >"$TMP/fiche.json" || refus
  PY inventaire-reduit "$fiche" "$TMP/charge.json" >"$TMP/inventaire.json" || refus
  SOUVERAIN_INVENTAIRE_REDUIT=1 python3 -I "$INSTALL_DIR/lib/inventaire.py" valider "$TMP/inventaire.json" "$INSTALL_DIR/inventaire.schema.json" || exit "$E_INVENTAIRE"
  local nom zone roles capacite
  read -r nom zone roles capacite < <(python3 -I -c 'import json,sys; f=json.load(open(sys.argv[1])); print(f["nom"], f["zone"], ".".join(f["roles"]), f.get("capacite","-"))' "$TMP/fiche.json")
  case ",${roles//./,}," in *,noeud-stockage-android,* | *,noeud-stockage-poste,*)
    die "$E_USAGE" "les rôles natifs (téléphone, poste de stockage) ne passent pas par cette commande : voir docs/exploitation/ajouter-une-machine.md §4 (installer-android.sh, installateurs de nœud de stockage)" ;;
  esac
  # 4. L'effet sur la grille : lu sur la grille si elle est lisible d'ici, sinon contrôlé par le serveur de contrôle à l'admission.
  if [ -n "$ETAT_GRILLE" ] || { [ -z "$RACINE" ] && [ -x "$(chemin /usr/local/bin/k3s)" ] && kc get --raw /readyz >/dev/null 2>&1; }; then
    jonction_lire_etat
    PY ajout "$TMP/etat.json" "$TMP/fiche.json" || refus
    journal INFO "effet sur la grille contrôlé : le placement reste valide avec $nom (zone $zone)"
  else
    journal ALERTE "grille non lisible depuis cette machine : l'effet sur le placement est contrôlé par le serveur de contrôle (./installer admettre-machine $nom), qui REFUSE tout ajout qui affaiblirait la grille"
  fi
  # 5. Autorité de certification de la grille : l'empreinte du code est celle que présente l'API.
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "comparerait l'empreinte de l'autorité de certification servie par $api/cacerts à celle du code"
  else
    local pem=${SOUVERAIN_CACERTS_FICHIER:-}
    if [ -z "$pem" ]; then
      command -v curl >/dev/null || die "$E_PREREQUIS" "curl absent"
      curl --proto '=https' --tlsv1.2 -fsSk --max-time 30 -o "$TMP/cacerts.pem" "$api/cacerts" || die "$E_PREREQUIS" "l'API de la grappe ($api) ne répond pas"
      pem=$TMP/cacerts.pem
    fi
    [ "$(PY empreinte-ca "$pem")" = "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["ca"])' "$TMP/charge.json")" ] ||
      die "$E_CODE" "l'autorité de certification présentée par $api n'est pas celle du code : machine non jointe (usurpation possible)"
    [ -z "$jeton" ] || {
      mkdir -p "$SECRETS"
      chmod 0700 "$SECRETS"
      (umask 077 && printf '%s' "$jeton" >"$SECRETS/jeton-amorcage-k3s")
    }
  fi
  # 5 bis. Machine seule : preflight.sh (lecture seule) ; en simulation, seul le verdict est rappelé (sortie stable).
  if [ "$SIMULER" = 1 ] && [ "$sans_preflight" != 1 ]; then
    local pf
    if pf=$(SOUVERAIN_INVENTAIRE_REDUIT=1 SOUVERAIN_PREFLIGHT_SANS_RACINE=$([ -n "$RACINE" ] && echo 1 || echo 0) \
      "$INSTALL_DIR/preflight.sh" --role noeud-travail --inventaire "$TMP/inventaire.json" --machine "$nom" "${laboratoire[@]}" 2>&1); then
      journal SIMULER "preflight de $nom : $(grep -m1 '^VERDICT' <<<"$pf" | sed 's/ — .*//; s/([^)]*)//')"
    else
      printf '%s\n' "$pf" >&2
      die "$E_PREFLIGHT" "machine $nom refusée par preflight.sh (voir le verdict ci-dessus) ; rien n'a été installé"
    fi
  fi
  # 6. Le rôle noeud-travail, tel quel (preflight de la machine compris), avec les déclarations posées comme étiquettes du nœud.
  export SOUVERAIN_JONCTION_ID=$id SOUVERAIN_JONCTION_ZONE=$zone SOUVERAIN_JONCTION_ROLES=$roles SOUVERAIN_JONCTION_CAPACITE=$capacite
  export SOUVERAIN_INVENTAIRE_REDUIT=1
  local args=(--inventaire "$TMP/inventaire.json" --role noeud-travail --machine "$nom")
  [ "$SIMULER" != 1 ] || args+=(--simuler)
  [ "$FORCER" != 1 ] || args+=(--forcer)
  [ "$sans_preflight" != 1 ] || args+=(--sans-preflight)
  "$INSTALL_DIR/installer.sh" "${args[@]}" "${laboratoire[@]}" || exit $?
  if [ "$SIMULER" != 1 ]; then
    preparer_journal
    mkdir -p "$JONCTION_DIR"
    printf '%s %s\n' "$id" "$nom" >"$JONCTION_DIR/jointe"
    audit "machine $nom a rejoint la grappe avec le code $id (zone $zone, rôles $roles)"
  fi
  echo "Machine $nom jointe. Étapes suivantes : approbation de l'empreinte du nœud (infra/grappe/inscription-noeuds.md), puis, sur un serveur de contrôle : ./installer admettre-machine $nom" >&2
}

# =====================================================================================================================
# admettre-machine (serveur de contrôle)
# =====================================================================================================================
cmd_admettre() {
  local nom="" fiche=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --fiche) fiche=${2:-}; shift 2 ;;
      --simuler) SIMULER=1; shift ;;
      --etat-grille) ETAT_GRILLE=${2:-}; shift 2 ;;
      -*) echo "argument inconnu : $1" >&2; usage ;;
      *) nom=$1; shift ;;
    esac
  done
  export SIMULER
  [ -n "$nom" ] || usage
  jonction_lire_etat
  local pres admis zone roles jid
  pres=$(PY champ "$TMP/etat.json" "$nom" nom) || die "$E_PREREQUIS" "la machine $nom n'a pas rejoint la grappe (./installer joindre d'abord)"
  [ -n "$pres" ] || die "$E_PREREQUIS" "la machine $nom n'a pas rejoint la grappe"
  admis=$(PY champ "$TMP/etat.json" "$nom" admis)
  [ "$admis" = oui ] || die "$E_PREREQUIS" "la machine $nom n'est pas admise (teinte souverain.internal/non-admis) : approuver d'abord son empreinte (infra/grappe/inscription-noeuds.md)"
  [ "$(PY champ "$TMP/etat.json" "$nom" pret)" = oui ] || die "$E_PREREQUIS" "la machine $nom n'est pas prête (Ready) : attendre ou réparer"
  jid=$(PY champ "$TMP/etat.json" "$nom" jonction)
  [ -n "$jid" ] || die "$E_CODE" "la machine $nom ne porte aucune étiquette de jonction : elle n'a pas rejoint avec un code (refus)"
  local fopt=()
  [ -z "$fiche" ] || { PY fiche "$fiche" - >"$TMP/fiche.json" || refus; fopt=(--fiche "$TMP/fiche.json"); }
  PY demande "$TMP/etat.json" "$nom" "${fopt[@]}" >"$TMP/demande.json" || refus
  zone=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["zone"])' "$TMP/demande.json")
  roles=$(python3 -I -c 'import json,sys; print(",".join(json.load(open(sys.argv[1]))["roles"]))' "$TMP/demande.json")
  # Le registre est l'autorité : zone et rôles déclarés par le nœud doivent être ceux que le code autorisait (usage unique).
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "contrôlerait le code $jid dans le registre (zone $zone, rôles $roles, usage unique) puis le placement de la grille avec $nom"
  else
    preparer_journal
    PY registre consommer "$JONCTION_DIR/registre.json" "$jid" "$nom" "$zone" "$roles" >/dev/null || { c=$?; audit "admission de $nom REFUSÉE (code $jid)"; exit "$c"; }
  fi
  PY ajout "$TMP/etat.json" "$TMP/demande.json" || refus
  local capacite dossier
  capacite=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("capacite",""))' "$TMP/demande.json")
  dossier=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("dossier_blocs",""))' "$TMP/demande.json")
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "poserait sur $nom la zone $zone ; stockage-objets : étiquette, instance Garage supplémentaire (facteur de réplication inchangé : 3), garage layout assign/apply ; stockage-blocs : disque Longhorn"
    return 0
  fi
  kc label node "$nom" --overwrite "topology.kubernetes.io/zone=$zone" >/dev/null
  case ",$roles," in *,stockage-objets,*)
    [ -n "$capacite" ] || die "$E_INVENTAIRE" "capacité déclarée absente pour $nom (stockage-objets)"
    kc label node "$nom" --overwrite "$(donnees_cle objets)=true" >/dev/null
    local avant apres
    avant=$(kc -n "$NS_OBJETS" get statefulset garage -o jsonpath='{.spec.replicas}')
    apres=$(PY compte "$TMP/etat.json" objets)
    # La machine vient d'être étiquetée : elle compte déjà si l'état l'ignorait.
    [ "$(PY champ "$TMP/etat.json" "$nom" porte)" != "" ] || apres=$((apres + 1))
    if [ "$apres" -gt "$avant" ]; then
      kc -n "$NS_OBJETS" scale statefulset/garage --replicas="$apres" >/dev/null
      kc -n "$NS_OBJETS" rollout status statefulset/garage --timeout=900s >/dev/null
    fi
    [ "$(kc -n "$NS_OBJETS" get pod "garage-$((apres - 1))" -o jsonpath='{.spec.nodeName}')" = "$nom" ] ||
      die 1 "l'instance garage-$((apres - 1)) n'a pas été placée sur $nom : aucune disposition posée (garage layout show pour voir l'état)"
    garage_connecter "$apres"
    sleep "${SOUVERAIN_GARAGE_PAUSE:-3}"
    garage_disposer "$apres" "$capacite"
    audit "machine $nom admise : instance Garage garage-$((apres - 1)) en zone $zone (capacité $capacite)"
    ;;
  esac
  case ",$roles," in *,stockage-blocs,*)
    [ -n "$dossier" ] || die "$E_USAGE" "stockage-blocs : --fiche requis (dossier du disque Longhorn)"
    kc label node "$nom" --overwrite "$(donnees_cle blocs)=true" node.longhorn.io/create-default-disk=config >/dev/null
    kc annotate node "$nom" --overwrite "node.longhorn.io/default-disks-config=[{\"path\":\"$dossier\",\"allowScheduling\":true}]" >/dev/null
    audit "machine $nom admise : disque Longhorn $dossier (zone $zone)"
    ;;
  esac
  audit "machine $nom admise (zone $zone, rôles $roles, code $jid)"
}

# =====================================================================================================================
# retirer-machine (serveur de contrôle)
# =====================================================================================================================

# Recopie terminée : plus aucune version historique de la disposition (tous les nœuds ont reçu leurs copies).
# Terminée = l'historique de la disposition ne mentionne plus de version « historical ». Une lecture qui échoue n'est JAMAIS terminée.
garage_recopie_terminee() {
  local h
  h=$(garage_exec garage-0 layout history 2>/dev/null | tr -d '\r') || return 1
  [[ "${h,,}" != *historical* ]]
}

jonction_attendre() { # description délai commande…
  local d=$1 delai=$2 t=0
  shift 2
  until "$@"; do
    t=$((t + 5))
    [ "$t" -le "$delai" ] || die "$E_RETRAIT" "$d : délai de ${delai}s dépassé ; rien n'a été supprimé, la machine reste dans la grille (relancer la même commande pour reprendre)"
    sleep "${SOUVERAIN_PAUSE:-5}"
  done
}

cmd_retirer() {
  local nom="" attente=${SOUVERAIN_ATTENTE_RETRAIT:-3600}
  while [ $# -gt 0 ]; do
    case "$1" in
      --simuler) SIMULER=1; shift ;;
      --attente) attente=${2:-}; shift 2 ;;
      --etat-grille) ETAT_GRILLE=${2:-}; shift 2 ;;
      -*) echo "argument inconnu : $1" >&2; usage ;;
      *) nom=$1; shift ;;
    esac
  done
  export SIMULER
  [ -n "$nom" ] || usage
  jonction_lire_etat
  PY retrait "$TMP/etat.json" "$nom" || refus
  local type roles
  type=$(PY champ "$TMP/etat.json" "$nom" type)
  roles=$(PY champ "$TMP/etat.json" "$nom" roles)
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "retirerait $nom (rôles $roles) : retrait refusé d'avance si une donnée passait sous trois copies ; Garage layout remove puis attente de la recopie ; Longhorn évacuation puis attente ; k3s cordon, drain, suppression du nœud ; rien n'est supprimé avant la fin de la recopie"
    return 0
  fi
  preparer_journal
  audit "retrait de $nom demandé (rôles $roles)"
  local ver id pod n ordinal
  if [ "$type" = natif ]; then
    id=$nom
    ver=$(garage_exec garage-0 layout show 2>/dev/null | sed -n 's/^Current cluster layout version: *//p' | tr -d '\r')
    garage_exec garage-0 layout remove "$id" >/dev/null
    garage_exec garage-0 layout apply --version "$((${ver:-0} + 1))" >/dev/null
    jonction_attendre "recopie des données de $nom" "$attente" garage_recopie_terminee
    audit "nœud natif $nom retiré de la disposition de Garage, recopie terminée"
    return 0
  fi
  case ",$roles," in *,stockage-objets,*)
    pod=$(kc -n "$NS_OBJETS" get pod -l app=garage -o jsonpath="{range .items[?(@.spec.nodeName==\"$nom\")]}{.metadata.name}{end}")
    [ -n "$pod" ] || die 1 "aucune instance Garage sur $nom"
    n=$(kc -n "$NS_OBJETS" get statefulset garage -o jsonpath='{.spec.replicas}')
    ordinal=${pod##*-}
    # Un StatefulSet ne retire que la dernière instance : retirer une autre ferait déplacer son volume ou perdre sa place.
    [ "$ordinal" -eq "$((n - 1))" ] || die "$E_RETRAIT" "l'instance $pod de $nom n'est pas la dernière du StatefulSet (garage-$((n - 1))) : retirer d'abord la machine la plus récemment ajoutée (limite documentée)"
    id=$(garage_id "$pod")
    ver=$(garage_exec garage-0 layout show 2>/dev/null | sed -n 's/^Current cluster layout version: *//p' | tr -d '\r')
    garage_exec garage-0 layout remove "$id" >/dev/null
    garage_exec garage-0 layout apply --version "$((${ver:-0} + 1))" >/dev/null
    jonction_attendre "recopie des données de $nom (Garage)" "$attente" garage_recopie_terminee
    kc -n "$NS_OBJETS" scale statefulset/garage --replicas="$((n - 1))" >/dev/null
    kc label node "$nom" "$(donnees_cle objets)-" >/dev/null
    audit "instance $pod retirée de la disposition de Garage, recopie terminée, instance arrêtée"
    ;;
  esac
  case ",$roles," in *,stockage-blocs,*)
    kc -n "$NS_LONGHORN" patch nodes.longhorn.io "$nom" --type merge -p '{"spec":{"allowScheduling":false,"evictionRequested":true}}' >/dev/null
    jonction_attendre "évacuation des volumes Longhorn de $nom" "$attente" longhorn_evacue "$nom"
    kc label node "$nom" "$(donnees_cle blocs)-" >/dev/null
    audit "volumes Longhorn évacués de $nom (trois répliques reconstruites ailleurs)"
    ;;
  esac
  kc cordon "$nom" >/dev/null
  kc drain "$nom" --ignore-daemonsets --delete-emptydir-data --timeout=600s >/dev/null
  kc delete node "$nom" >/dev/null
  audit "machine $nom retirée de la grille (drain puis suppression du nœud). Sur la machine : desinstaller.sh --role noeud-travail"
}
NS_LONGHORN=${NS_LONGHORN:-longhorn-system}
longhorn_evacue() { # nœud : plus aucune réplique de volume sur lui
  [ "$(kc -n "$NS_LONGHORN" get replicas.longhorn.io -o jsonpath='{range .items[*]}{.spec.nodeID}{"\n"}{end}' 2>/dev/null | grep -cx "$1" || true)" = 0 ]
}

# =====================================================================================================================
cmd_machines() {
  local json=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --json) json=(--json); shift ;;
      --etat-grille) ETAT_GRILLE=${2:-}; shift 2 ;;
      *) echo "argument inconnu : $1" >&2; usage ;;
    esac
  done
  jonction_lire_etat
  PY machines "$TMP/etat.json" "${json[@]}"
}

[ $# -ge 1 ] || usage
sous=$1
shift
case "$sous" in
  jeton-jonction) cmd_jeton "$@" ;;
  joindre) cmd_joindre "$@" ;;
  admettre-machine) cmd_admettre "$@" ;;
  retirer-machine) cmd_retirer "$@" ;;
  machines) cmd_machines "$@" ;;
  *) echo "commande inconnue : $sous" >&2; usage ;;
esac
