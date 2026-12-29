#!/usr/bin/env bash
# Rôle « proxy-sortie » (SVC-11, APP-12, T5-01, ADR-49) : proxy de sortie Squid de la région, DANS la grappe (infra/proxy-sortie/proxy-sortie.yaml :
# un pod, Squid + réconciliateur de l'API qui écrit sa configuration depuis le registre). S'exécute depuis un serveur de contrôle qui porte
# aussi le rôle plateforme (l'image du réconciliateur est celle de l'API, par empreinte). Squid : image de versions.lock ([squid]) PAR
# EMPREINTE ; AUCUNE section [squid] n'existe aujourd'hui : l'installateur REFUSE net, « version à figer par le MOA » (ADR-49 dit la
# version « figée dans versions.lock », elle ne l'est pas ; ENG-01 interdit de l'inventer). Le manifeste du dépôt n'est jamais modifié :
# les deux images sont remplacées EN MÉMOIRE.
# SECRET proxy-sortie-pg (clé « url » : URL PostgreSQL du rôle applicatif lu par le réconciliateur) : FOURNI par le MOA, jamais composé
# ici. Raison (contradiction signalée, ENG-11) : la politique réseau du manifeste n'ouvre le port 5432 que vers l'espace souverain-donnees
# (MariaDB, aucun PostgreSQL), alors que la base du registre (souverain-controle-pg) est dans souverain-controle : le réconciliateur ne
# pourrait pas la joindre. À trancher par le MOA / h33 (docs/suivi/coordination.md).
# NON VÉRIFIÉ : Squid dans la grappe (l'essai de grappe ne porte que les politiques réseau), Internet réel, TLS de bout en bout, IPv6.
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_PROXY_SORTIE_UNITES=""
ROLE_PROXY_SORTIE_FICHIERS=""
NS_SORTIE=souverain-sortie

proxy_images() {
  SQUID_IMAGE=$(image_figee squid "$INV_REGISTRE")
  reference_par_empreinte "$INV_API_DEPOT" "$INV_API_EMPREINTE" >/dev/null
}

proxy_prerequis() {
  secret_fourni proxy-sortie-pg-url "URL PostgreSQL du rôle applicatif pour le réconciliateur du proxy de sortie (décision du MOA : base et espace, voir l'en-tête du rôle)" >/dev/null
  if [ "$SIMULER" = 1 ]; then journal SIMULER "contrôlerait que la grappe répond (kubectl get --raw /readyz)"; return 0; fi
  systemd_actif || die "$E_PREREQUIS" "pas de systemd actif : le rôle proxy-sortie exige une grappe k3s démarrée"
  kc get --raw /readyz >/dev/null 2>&1 || die "$E_PREREQUIS" "la grappe ne répond pas : installer et démarrer le rôle serveur-controle d'abord"
}

# Manifeste du dépôt, images remplacées en mémoire : l'API par rendre.sh (empreinte du registre), Squid par l'image figée.
proxy_manifeste() {
  local m=$DEPOT/infra/proxy-sortie/proxy-sortie.yaml
  [ "$(grep -c 'image: mirror.gcr.io/ubuntu/squid@sha256:' "$m")" = 1 ] || die "$E_VERSION" "manifeste $m modifié : image Squid introuvable (adapter l'installateur, ENG-01)"
  [ "$(grep -c 'image: souverainnet/api:essai' "$m")" = 1 ] || die "$E_VERSION" "manifeste $m modifié : image du réconciliateur introuvable (adapter l'installateur, ENG-01)"
  "$DEPOT/infra/platform/deploiement/rendre.sh" api "$INV_API_DEPOT" "$INV_API_EMPREINTE" "$m" |
    sed "s#image: mirror.gcr.io/ubuntu/squid@sha256:[0-9a-f]*\$#image: $SQUID_IMAGE#"
}

proxy_appliquer() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "rendrait infra/proxy-sortie/proxy-sortie.yaml (Squid $SQUID_IMAGE ; réconciliateur $INV_API_DEPOT@$INV_API_EMPREINTE), créerait l'espace $NS_SORTIE et le Secret proxy-sortie-pg (URL fournie par le MOA, non affichée), appliquerait, attendrait le déploiement proxy-sortie"
    return 0
  fi
  kc create namespace "$NS_SORTIE" --dry-run=client -o yaml | kc apply -f - >/dev/null
  kc -n "$NS_SORTIE" create secret generic proxy-sortie-pg --from-file=url="$SECRETS/proxy-sortie-pg-url" --dry-run=client -o yaml | kc apply -f - >/dev/null
  proxy_manifeste | kc apply -f - >/dev/null
  kc -n "$NS_SORTIE" rollout status deployment/proxy-sortie --timeout=600s >/dev/null
  journal INFO "proxy de sortie déployé (refus par défaut : rien ne sort sans règle approuvée par un opérateur, SVC-11)"
}

role_proxy_sortie() {
  a_le_role proxy-sortie || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle proxy-sortie dans l'inventaire"
  [ -n "${INV_API_DEPOT:-}" ] || die "$E_INVENTAIRE" "le rôle proxy-sortie exige le bloc plateforme sur la même machine (image du réconciliateur)"
  proxy_images
  etape proxy-sortie prerequis proxy_prerequis
  etape proxy-sortie appliquer proxy_appliquer
}

purge_proxy_sortie() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "supprimerait l'espace $NS_SORTIE (proxy, politiques réseau du proxy)"; return 0; fi
  kc delete namespace "$NS_SORTIE" --ignore-not-found --wait=false >/dev/null
  journal INFO "espace $NS_SORTIE supprimé"
}
