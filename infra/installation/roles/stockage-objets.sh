#!/usr/bin/env bash
# Rôle « stockage-objets » (DAT-09 à DAT-14, ADR-07) : Garage, trois copies sur trois zones physiques, mode cohérent. S'exécute
# UNE fois par région depuis un serveur de contrôle (kubectl). Le manifeste est celui du dépôt (infra/platform/garage/
# grappe-objets.yaml), adapté EN MÉMOIRE par lib/rendu.py : nombre d'instances, volume, confinement aux machines porteuses
# (inventaire : machines[].donnees.porte contient « objets »), politique de tirage (le miroir interne sert l'image).
# La disposition (une zone par instance = zone du nœud qui l'héberge) est posée par lib/garage.sh ; sans disposition
# Garage n'accepte aucune donnée. Secrets (RPC, administration, métriques) tirés sur place, jamais dans le dépôt.
# INV-06 : Garage réplique seul (volumes locaux, local-path) ; DAT-13 : aucune protection contre l'effacement hors sauvegardes.
# NON VÉRIFIÉ : trois machines réelles (disques, zones physiques, perte d'une machine) ; le comportement sur grappe k3d
# est celui des essais tests/grappe/objets.test.ts ; la disposition est essayée sur de vraies instances Garage en conteneurs.
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_STOCKAGE_OBJETS_UNITES=""
ROLE_STOCKAGE_OBJETS_FICHIERS=""

objets_prerequis() { donnees_prerequis objets; }

objets_etiquettes() { donnees_etiqueter objets; }

objets_secrets() {
  secret_local garage-rpc 32 hex >/dev/null
  secret_local garage-admin 32 hex >/dev/null
  secret_local garage-metriques 32 hex >/dev/null
}

objets_manifeste() {
  local m=$DEPOT/infra/platform/garage/grappe-objets.yaml
  version_figee garage >/dev/null
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "rendrait infra/platform/garage/grappe-objets.yaml pour ${INV_OBJETS_REPLIQUES:-3} instances sur les machines porteuses (volume ${INV_OBJETS_VOLUME:-?}, image garage par empreinte de versions.lock, tirage depuis le miroir) puis l'appliquerait"
    journal SIMULER "créerait le Secret garage-secrets (jetons tirés sur place, non affichés)"
    return 0
  fi
  # Grille étendue (./installer admettre-machine) : plus d'instances que de copies. Rejouer l'installation avec l'inventaire d'origine
  # ne doit JAMAIS réduire le nombre d'instances (ce serait retirer des machines en silence) ; le facteur de réplication reste celui du TDR.
  local vivantes instances=$INV_OBJETS_REPLIQUES
  vivantes=$(kc -n "$NS_OBJETS" get statefulset garage -o jsonpath='{.spec.replicas}' 2>/dev/null || true)
  if [[ "$vivantes" =~ ^[0-9]+$ ]] && [ "$vivantes" -gt "$instances" ]; then
    journal ALERTE "Garage compte $vivantes instances (grille étendue) : conservées ; l'inventaire n'en décrit que $INV_OBJETS_REPLIQUES"
    instances=$vivantes
  fi
  donnees_rendre objets "$instances" "$INV_OBJETS_VOLUME" "$INV_OBJETS_REPLIQUES" <"$m" | kc apply -f - >/dev/null
  # SEC-02 : le Secret n'est jamais versionné ; il est créé (ou mis à jour à l'identique) depuis les fichiers locaux.
  kc -n "$NS_OBJETS" create secret generic garage-secrets \
    --from-file=rpc_secret="$SECRETS/garage-rpc" --from-file=admin_token="$SECRETS/garage-admin" \
    --from-file=metrics_token="$SECRETS/garage-metriques" --dry-run=client -o yaml | kc apply -f - >/dev/null
  kc -n "$NS_OBJETS" rollout status statefulset/garage --timeout=900s >/dev/null
  journal INFO "instances de Garage prêtes"
}

objets_disposition() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "présenterait les instances les unes aux autres, assignerait à chacune la zone de son nœud (capacité ${INV_OBJETS_CAPACITE:-?}) et appliquerait la disposition (garage layout)"
    return 0
  fi
  garage_connecter "$INV_OBJETS_REPLIQUES"
  sleep 3
  garage_disposer "$INV_OBJETS_REPLIQUES" "$INV_OBJETS_CAPACITE"
}

objets_verifier() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "vérifierait : toutes les instances ont un rôle, au moins 3 zones distinctes dans la disposition (DAT-09), instances sur des nœuds distincts"
    return 0
  fi
  garage_verifier "$INV_OBJETS_REPLIQUES" 3
  local d
  d=$(donnees_dispersion "$NS_OBJETS" app=garage)
  [ "${d%% *}" -ge "$INV_OBJETS_REPLIQUES" ] || die 1 "Garage : ${d%% *} nœud(s) distinct(s) pour $INV_OBJETS_REPLIQUES instances (CLU-09)"
  journal INFO "Garage : instances sur ${d%% *} nœuds distincts et ${d##* } zones"
}

role_stockage_objets() {
  a_le_role stockage-objets || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle stockage-objets dans l'inventaire"
  [ -n "${INV_OBJETS_REPLIQUES:-}" ] || die "$E_INVENTAIRE" "bloc donnees.objets absent de l'inventaire"
  donnees_alertes
  etape stockage-objets prerequis objets_prerequis
  etape stockage-objets etiquettes objets_etiquettes
  etape stockage-objets secrets objets_secrets
  etape stockage-objets manifeste objets_manifeste
  etape stockage-objets disposition objets_disposition
  etape stockage-objets verification objets_verifier
}

purge_stockage_objets() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "supprimerait l'espace $NS_OBJETS (instances, volumes et DONNÉES, irréversible)"; return 0; fi
  kc delete namespace "$NS_OBJETS" --ignore-not-found --wait=false >/dev/null
  journal INFO "espace $NS_OBJETS supprimé : instances, volumes et données de Garage"
}
