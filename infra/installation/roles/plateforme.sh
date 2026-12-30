#!/usr/bin/env bash
# Rôle « plateforme » : plan de contrôle sur la grappe k3s — opérateur CloudNativePG (manifeste figé par somme),
# base du plan de contrôle (infra/grappe/plan-de-controle.yaml), Valkey, API et panneau (images posées PAR EMPREINTE
# par infra/platform/deploiement/rendre.sh), Secret des variables de l'API (docs/exploitation/variables-api.md).
# Les migrations (apps/api/migrations) sont appliquées PAR L'API à son démarrage (`migrer`, principal.ts) : jamais à la
# main. Le rôle prépare les deux rôles PostgreSQL (propriétaire des tables, rôle applicatif sans droit sur le schéma).
# S'exécute depuis un serveur de contrôle (kubectl du binaire k3s).
# NON VÉRIFIÉ : tout (aucune grappe réelle ici) ; assemblage de production incomplet côté dépôt, voir
# variables-api.md §4 : jeton et droits du compte de service, volumes (ancre d'audit, journal des passerelles),
# binaires syft/osv-scanner. Ces écarts ne sont PAS comblés par l'installateur (décisions du MOA).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_PLATEFORME_UNITES=""
ROLE_PLATEFORME_FICHIERS=""
NS=souverain-controle

plateforme_images() {
  reference_par_empreinte "$INV_API_DEPOT" "$INV_API_EMPREINTE" >/dev/null
  reference_par_empreinte "$INV_PANNEAU_DEPOT" "$INV_PANNEAU_EMPREINTE" >/dev/null
  VALKEY_IMAGE=$(image_figee valkey "$INV_REGISTRE")
}

plateforme_prerequis() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "contrôlerait que la grappe répond (kubectl get --raw /readyz)"; return 0; fi
  systemd_actif || die "$E_PREREQUIS" "pas de systemd actif : le rôle plateforme exige une grappe k3s démarrée"
  kc get --raw /readyz >/dev/null 2>&1 || die "$E_PREREQUIS" "la grappe ne répond pas : installer et démarrer le rôle serveur-controle d'abord"
}

plateforme_operateur() {
  local manifeste=$DEPOT/infra/platform/cnpg/cnpg-1.30.2.yaml somme
  somme=$(cut -d' ' -f1 "$manifeste.sha256")
  version_figee cloudnative-pg >/dev/null
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "vérifierait la somme de infra/platform/cnpg/cnpg-1.30.2.yaml puis appliquerait l'opérateur CloudNativePG (server-side)"
    return 0
  fi
  verifier_somme "$manifeste" "$somme"
  kc apply --server-side -f "$manifeste" >/dev/null
  kc -n cnpg-system rollout status deployment/cnpg-controller-manager --timeout=300s >/dev/null
  journal INFO "opérateur CloudNativePG prêt"
}

plateforme_secrets_locaux() {
  secret_local pg-migration 24 hex >/dev/null
  secret_local pg-app 24 hex >/dev/null
  secret_local valkey 24 hex >/dev/null
  secret_local cle-curseurs 32 >/dev/null
  secret_local cle-crochets 32 >/dev/null
}

# Fusionne les variables fournies par le MOA et celles générées ; refuse tout manque (liste complète) et toute
# variable interdite. Écrit un fichier temporaire 0600 (jamais dans le dépôt, jamais affiché).
plateforme_variables() { # fichier_sortie
  local sortie=$1 f=$SECRETS/variables-api.env liste=$INSTALL_DIR/variables-api.obligatoires nom origine manquants="" lu emetteur=""
  if [ ! -s "$f" ]; then
    if [ "$SIMULER" = 1 ]; then
      journal ALERTE "fichier à fournir par le MOA : $SECRETS_LOGIQUE/variables-api.env (modèle : infra/installation/variables-api.exemple.env)"
      : >"$sortie"
    else
      die "$E_PREREQUIS" "fichier à fournir par le MOA, absent : $SECRETS_LOGIQUE/variables-api.env (modèle : infra/installation/variables-api.exemple.env)"
    fi
  else
    : >"$sortie"
    while IFS= read -r lu || [ -n "$lu" ]; do
      case "$lu" in '' | '#'*) continue ;; esac
      [[ "$lu" =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]] || die "$E_PREREQUIS" "ligne invalide dans variables-api.env (NOM=valeur attendu) : ${lu%%=*}"
      nom=${BASH_REMATCH[1]}
      [ -n "${BASH_REMATCH[2]}" ] || continue
      case "$nom" in
        SOUVERAIN_APERCU_DEMO | SOUVERAIN_BANC_SANS_GVISOR) die "$E_PREREQUIS" "variable interdite en production : $nom (variables-api.md §3)" ;;
        SOUVERAIN_PROFIL) [ "${BASH_REMATCH[2]}" = prod ] || die "$E_PREREQUIS" "SOUVERAIN_PROFIL doit valoir prod (ou être absente)" ;;
        PASSERELLE_ACCES_ADMIN_*) die "$E_PREREQUIS" "$nom est posée depuis l'inventaire (bloc acces_admin) : ne pas la fournir dans variables-api.env" ;;
        PASSERELLE_PORTAIL_CLIENTS_* | SOUVERAIN_PORTAIL_ORIGINE | SOUVERAIN_OIDC_EMETTEUR_LOCATAIRES)
          die "$E_PREREQUIS" "$nom est posée depuis l'inventaire (bloc portail_clients) : ne pas la fournir dans variables-api.env" ;;
        SOUVERAIN_OIDC_EMETTEUR) emetteur=${BASH_REMATCH[2]} ;;
        SOUVERAIN_PANNEAU_ORIGINE)
          if [ -n "${INV_ACCES_ADMIN_HOTE:-}" ] && [ "${BASH_REMATCH[2]}" != "https://$INV_ACCES_ADMIN_HOTE" ]; then
            die "$E_PREREQUIS" "SOUVERAIN_PANNEAU_ORIGINE doit valoir https://$INV_ACCES_ADMIN_HOTE (inventaire, bloc acces_admin) ou être absente"
          fi
          [ -z "${INV_ACCES_ADMIN_HOTE:-}" ] || continue
          ;;
        SOUVERAIN_* | PASSERELLE_*) ;;
        *) die "$E_PREREQUIS" "variable étrangère à l'API refusée : $nom" ;;
      esac
      if grep -qE "^$nom genere\$" "$liste"; then die "$E_PREREQUIS" "$nom est générée par l'installateur : ne pas la fournir"; fi
      printf '%s\n' "$lu" >>"$sortie"
    done <"$f"
  fi
  while read -r nom origine; do
    case "$nom" in '' | '#'*) continue ;; esac
    [ "$origine" = fourni ] || continue
    grep -q "^$nom=" "$sortie" || manquants="$manquants $nom"
  done <"$liste"
  if [ -n "$manquants" ] && [ "$SIMULER" != 1 ]; then
    die "$E_PREREQUIS" "variables obligatoires absentes de variables-api.env :$manquants"
  elif [ -n "$manquants" ]; then
    journal ALERTE "variables à fournir par le MOA :$manquants"
  fi
  if [ "$SIMULER" != 1 ]; then
    {
      printf 'SOUVERAIN_PROFIL=prod\n'
      printf 'SOUVERAIN_PG_MIGRATION=postgres://souverain_migration:%s@souverain-controle-pg-rw.%s.svc:5432/app\n' "$(cat "$SECRETS/pg-migration")" "$NS"
      printf 'SOUVERAIN_PG_APP=postgres://souverain_app:%s@souverain-controle-pg-rw.%s.svc:5432/app\n' "$(cat "$SECRETS/pg-app")" "$NS"
      printf 'SOUVERAIN_VALKEY=redis://:%s@souverain-valkey.%s.svc:6379\n' "$(cat "$SECRETS/valkey")" "$NS"
      printf 'SOUVERAIN_CLE_CURSEURS=%s\nSOUVERAIN_CLE_CROCHETS=%s\n' "$(cat "$SECRETS/cle-curseurs")" "$(cat "$SECRETS/cle-crochets")"
      # Accès durable de l'administrateur (INF-05) : posé SEULEMENT si l'inventaire le déclare ; absent, aucune exposition.
      if [ -n "${INV_ACCES_ADMIN_RESEAU:-}" ]; then
        printf 'PASSERELLE_ACCES_ADMIN_HOTE=%s\nPASSERELLE_ACCES_ADMIN_RESEAU=%s\n' "$INV_ACCES_ADMIN_HOTE" "$INV_ACCES_ADMIN_RESEAU"
        printf 'SOUVERAIN_PANNEAU_ORIGINE=https://%s\n' "$INV_ACCES_ADMIN_HOTE"
      fi
      # Lien public du portail des clients (D32) : posé SEULEMENT si l'inventaire le déclare ; absent, aucune exposition. L'émetteur du
      # realm « locataires » se déduit de celui du realm « plateforme » (même Keycloak) : un autre schéma de nom est refusé net.
      if [ -n "${INV_PORTAIL_CLIENTS_HOTE:-}" ]; then
        [[ "$emetteur" =~ ^(https://.+)/realms/plateforme$ ]] ||
          die "$E_PREREQUIS" "portail_clients : SOUVERAIN_OIDC_EMETTEUR doit se terminer par /realms/plateforme (l'émetteur du realm locataires s'en déduit)"
        printf 'PASSERELLE_PORTAIL_CLIENTS_HOTE=%s\nSOUVERAIN_PORTAIL_ORIGINE=https://%s\n' "$INV_PORTAIL_CLIENTS_HOTE" "$INV_PORTAIL_CLIENTS_HOTE"
        printf 'SOUVERAIN_OIDC_EMETTEUR_LOCATAIRES=%s/realms/locataires\n' "${BASH_REMATCH[1]}"
      fi
    } >>"$sortie"
  fi
}

# Document Cluster de la base du plan de contrôle (infra/grappe/plan-de-controle.yaml), seul : le fichier porte aussi l'API.
# Quand l'inventaire place les bases (machines porteuses « postgres »), les instances sont confinées à ces machines
# (rendu en mémoire, lib/rendu.py) : même règle que la grappe mutualisée (TDR §7.1 : db, anti-affinité stricte).
plateforme_cluster() {
  donnees_extraire --kind Cluster <"$DEPOT/infra/grappe/plan-de-controle.yaml" |
    if [ -n "${INV_PORTEURS_POSTGRES:-}" ]; then donnees_rendre postgres "${INV_POSTGRES_INSTANCES:-3}"; else cat; fi
}

# Pose les deux rôles PostgreSQL du plan de contrôle sur le PRIMAIRE d'une grappe CloudNativePG (espace, grappe). Idempotent :
# un rôle existant garde ses attributs, seul le mot de passe est réaligné sur le secret local. Les mots de passe passent par
# l'entrée standard de psql (jamais dans les arguments d'une commande).
plateforme_poser_roles() { # espace grappe
  local ns=$1 grappe=$2 pod
  pod=$(kc -n "$ns" get pod -l "cnpg.io/cluster=$grappe,cnpg.io/instanceRole=primary" -o name | head -n 1)
  [ -n "$pod" ] || die 1 "primaire de la base $grappe introuvable (espace $ns)"
  {
    printf "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'souverain_migration') THEN CREATE ROLE souverain_migration LOGIN CREATEROLE; END IF; END \$\$;\n"
    printf "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'souverain_app') THEN CREATE ROLE souverain_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT; END IF; END \$\$;\n"
    printf "ALTER ROLE souverain_migration PASSWORD '%s';\n" "$(cat "$SECRETS/pg-migration")"
    printf "ALTER ROLE souverain_app PASSWORD '%s';\n" "$(cat "$SECRETS/pg-app")"
    printf 'ALTER DATABASE app OWNER TO souverain_migration;\nALTER SCHEMA public OWNER TO souverain_migration;\n'
  } | kc -n "$ns" exec -i "$pod" -c postgres -- psql -v ON_ERROR_STOP=1 -U postgres -d app >/dev/null
}

plateforme_base() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "créerait l'espace $NS, le Secret souverain-valkey, appliquerait la base CloudNativePG et Valkey (image $INV_REGISTRE/…@empreinte figée)"
    journal SIMULER "poserait les rôles PostgreSQL souverain_migration (propriétaire de la base, CREATEROLE) et souverain_app (sans droit sur le schéma) depuis des mots de passe générés sur place"
    return 0
  fi
  kc create namespace "$NS" --dry-run=client -o yaml | kc apply -f - >/dev/null
  kc -n "$NS" create secret generic souverain-valkey --from-file=motdepasse="$SECRETS/valkey" --dry-run=client -o yaml | kc apply -f - >/dev/null
  plateforme_cluster | kc apply -f - >/dev/null
  sed "s#@IMAGE_VALKEY@#$VALKEY_IMAGE#" "$INSTALL_DIR/manifestes/valkey.yaml" | kc apply -f - >/dev/null
  kc -n "$NS" wait --for=condition=Ready cluster/souverain-controle-pg --timeout=900s >/dev/null
  plateforme_poser_roles "$NS" souverain-controle-pg
  journal INFO "rôles PostgreSQL du plan de contrôle prêts"
}

plateforme_api() {
  local env tmp fichiers=$SECRETS/fichiers
  if [ "$SIMULER" = 1 ]; then
    tmp=$(mktemp)
    plateforme_variables "$tmp"
    rm -f "$tmp"
    journal SIMULER "créerait le Secret souverain-api (variables-api.env fusionné avec les valeurs générées) et le Secret souverain-api-fichiers"
    journal SIMULER "rendrait infra/platform/deploiement/rendre.sh api $INV_API_DEPOT@$INV_API_EMPREINTE puis appliquerait le plan de contrôle et le Service"
    journal SIMULER "les migrations sont appliquées par l'API à son démarrage ; attendrait le déploiement souverain-api"
    return 0
  fi
  env=$(mktemp)
  # shellcheck disable=SC2064
  trap "rm -f '$env'" RETURN
  chmod 0600 "$env"
  plateforme_variables "$env"
  kc -n "$NS" create secret generic souverain-api --from-env-file="$env" --dry-run=client -o yaml | kc apply -f - >/dev/null
  if [ -d "$fichiers" ] && [ -n "$(ls -A "$fichiers")" ]; then
    kc -n "$NS" create secret generic souverain-api-fichiers --from-file="$fichiers" --dry-run=client -o yaml | kc apply -f - >/dev/null
  else
    journal ALERTE "aucun fichier dans $SECRETS_LOGIQUE/fichiers : les variables « fichier » de l'API ne pointent vers rien"
  fi
  "$DEPOT/infra/platform/deploiement/rendre.sh" api "$INV_API_DEPOT" "$INV_API_EMPREINTE" | kc apply -f - >/dev/null
  if [ -d "$fichiers" ] && [ -n "$(ls -A "$fichiers")" ]; then
    kc -n "$NS" patch deployment souverain-api --type strategic -p \
      '{"spec":{"template":{"spec":{"volumes":[{"name":"fichiers","secret":{"secretName":"souverain-api-fichiers"}}],"containers":[{"name":"api","volumeMounts":[{"name":"fichiers","mountPath":"/etc/souverain/fichiers","readOnly":true}]}]}}}}' >/dev/null
  fi
  kc -n "$NS" rollout status deployment/souverain-api --timeout=600s >/dev/null
  journal INFO "API déployée (migrations appliquées par son démarrage)"
}

plateforme_panneau() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "rendrait infra/platform/deploiement/rendre.sh panneau $INV_PANNEAU_DEPOT@$INV_PANNEAU_EMPREINTE puis l'appliquerait"
    return 0
  fi
  "$DEPOT/infra/platform/deploiement/rendre.sh" panneau "$INV_PANNEAU_DEPOT" "$INV_PANNEAU_EMPREINTE" | kc apply -f - >/dev/null
  kc -n "$NS" rollout status deployment/souverain-panneau --timeout=300s >/dev/null
  journal INFO "panneau déployé (interne à la grappe : jamais public, flux-publics.yaml)"
}

# Route de passerelle du panneau (infra/passerelle/route-panneau.sql, rejouable) : posée SEULEMENT si l'inventaire déclare
# `acces_admin`. La passerelle ne la sert alors qu'aux sources du réseau d'administration (PASSERELLE_ACCES_ADMIN_*).
plateforme_acces_admin() {
  local ip pod sql=$DEPOT/infra/passerelle/route-panneau.sql
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "poserait la route $INV_ACCES_ADMIN_HOTE vers le Service souverain-panneau (adresse du Service lue dans la grappe, port 8080) dans la région $INV_REGION, servie aux seules sources $INV_ACCES_ADMIN_RESEAU"
    return 0
  fi
  ip=$(kc -n "$NS" get service souverain-panneau -o jsonpath='{.spec.clusterIP}')
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "$E_PREREQUIS" "adresse du Service souverain-panneau illisible (« $ip ») : le panneau est-il déployé ?"
  pod=$(kc -n "$NS" get pod -l "cnpg.io/cluster=souverain-controle-pg,cnpg.io/instanceRole=primary" -o name | head -n 1)
  [ -n "$pod" ] || die 1 "primaire de la base souverain-controle-pg introuvable (espace $NS)"
  kc -n "$NS" exec -i "$pod" -c postgres -- psql -v ON_ERROR_STOP=1 -U postgres -d app \
    -v "nom=$INV_ACCES_ADMIN_HOTE" -v "amont=$ip:8080" -v "region=$INV_REGION" -f - <"$sql" >/dev/null
  journal INFO "route $INV_ACCES_ADMIN_HOTE posée (sources admises : $INV_ACCES_ADMIN_RESEAU)"
}

# Route de passerelle du PORTAIL DES CLIENTS (infra/passerelle/route-portail.sql, rejouable) : posée SEULEMENT si l'inventaire déclare
# `portail_clients`. L'amont est le Service du panneau ; ce que l'hôte laisse passer est décidé par la passerelle (liste fermée).
plateforme_portail_clients() {
  local ip pod sql=$DEPOT/infra/passerelle/route-portail.sql
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "poserait la route publique $INV_PORTAIL_CLIENTS_HOTE vers le Service souverain-panneau (adresse du Service lue dans la grappe, port 8080) dans la région $INV_REGION : portail et routes d'API du portail seulement, ouverte à toute source"
    return 0
  fi
  ip=$(kc -n "$NS" get service souverain-panneau -o jsonpath='{.spec.clusterIP}')
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "$E_PREREQUIS" "adresse du Service souverain-panneau illisible (« $ip ») : le panneau est-il déployé ?"
  pod=$(kc -n "$NS" get pod -l "cnpg.io/cluster=souverain-controle-pg,cnpg.io/instanceRole=primary" -o name | head -n 1)
  [ -n "$pod" ] || die 1 "primaire de la base souverain-controle-pg introuvable (espace $NS)"
  kc -n "$NS" exec -i "$pod" -c postgres -- psql -v ON_ERROR_STOP=1 -U postgres -d app \
    -v "nom=$INV_PORTAIL_CLIENTS_HOTE" -v "amont=$ip:8080" -v "region=$INV_REGION" -f - <"$sql" >/dev/null
  journal INFO "route publique $INV_PORTAIL_CLIENTS_HOTE posée (lien à donner aux clients : https://$INV_PORTAIL_CLIENTS_HOTE/)"
}

role_plateforme() {
  a_le_role plateforme || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle plateforme dans l'inventaire"
  [ -n "${INV_API_DEPOT:-}" ] || die "$E_INVENTAIRE" "bloc plateforme absent pour $INV_MACHINE"
  plateforme_images
  etape plateforme prerequis plateforme_prerequis
  etape plateforme operateur plateforme_operateur
  etape plateforme secrets plateforme_secrets_locaux
  etape plateforme base plateforme_base
  etape plateforme api plateforme_api
  etape plateforme panneau plateforme_panneau
  if [ -n "${INV_ACCES_ADMIN_RESEAU:-}" ]; then etape plateforme acces-admin plateforme_acces_admin; fi
  if [ -n "${INV_PORTAIL_CLIENTS_HOTE:-}" ]; then etape plateforme portail-clients plateforme_portail_clients; fi
  journal ALERTE "écarts non comblés (variables-api.md §4) : droits du compte de service, volumes de l'ancre d'audit et du journal des passerelles, syft/osv-scanner"
}
