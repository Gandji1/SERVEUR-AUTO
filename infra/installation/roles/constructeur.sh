#!/usr/bin/env bash
# Rôle « constructeur » (APP-03, APP-05, APP-09, ADR-55) : BuildKit SANS PRIVILÈGES, composant fixé par l'utilisateur le 2026-12-29
# (ratification du MOA attendue). Le rôle prépare l'ESPACE DE CONSTRUCTION de la grappe (infra/platform/construction/espace-construction-sources.yaml :
# réseau fermé, aucun secret ni jeton, limites) et affiche la valeur à poser dans l'API : SOUVERAIN_BUILDKIT_IMAGE, image de versions.lock
# ([buildkit]) PAR EMPREINTE, via le miroir du MOA (inventaire registre). Les constructions elles-mêmes sont des Jobs lancés par le plan de contrôle
# (domaine/construction-sources.ts) : le rôle n'exécute aucun code de locataire.
# Refus : sans section [buildkit] figée par empreinte dans versions.lock, le rôle REFUSE (« version à figer par le MOA ») ; aucune empreinte n'est inventée.
# Isolation : espace sans le profil Pod Security « restricted » (BuildKit sans privilèges exige seccomp et AppArmor non confinés) — dérogation compensée
# par gVisor, le réseau fermé et l'absence de secret (ADR-55). NON VÉRIFIÉ : application sur machines réelles, comportement sous gVisor.
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_CONSTRUCTEUR_UNITES=""
ROLE_CONSTRUCTEUR_FICHIERS=""
NS_CONSTRUCTION=construction-sources

constructeur_image() {
  BK_IMAGE=$(image_figee buildkit "$INV_REGISTRE")
  BK_VERSION=$(version_figee buildkit)
}

constructeur_prerequis() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "contrôlerait que la grappe répond (kubectl get --raw /readyz)"; return 0; fi
  systemd_actif || die "$E_PREREQUIS" "pas de systemd actif : le rôle constructeur exige une grappe k3s démarrée"
  kc get --raw /readyz >/dev/null 2>&1 || die "$E_PREREQUIS" "la grappe ne répond pas : installer et démarrer le rôle serveur-controle d'abord"
}

constructeur_espace() {
  local f=$DEPOT/infra/platform/construction/espace-construction-sources.yaml
  # shellcheck disable=SC2153 # E_VERSION est défini dans lib/commun.sh (BK_VERSION est une variable distincte)
  [ -f "$f" ] || die "$E_VERSION" "manifeste $f absent du dépôt"
  if [ "$SIMULER" = 1 ]; then journal SIMULER "appliquerait $f (espace $NS_CONSTRUCTION : réseau fermé, aucun secret, limites)"; return 0; fi
  kc apply -f "$f" >/dev/null
  journal INFO "espace $NS_CONSTRUCTION prêt ; à poser dans les variables de l'API : SOUVERAIN_BUILDKIT_IMAGE=$BK_IMAGE (BuildKit $BK_VERSION)"
}

constructeur_verifier() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "vérifierait : espace, compte de service sans jeton, refus par défaut du réseau, quota"; return 0; fi
  kc get namespace "$NS_CONSTRUCTION" >/dev/null 2>&1 || die 1 "espace $NS_CONSTRUCTION absent"
  kc -n "$NS_CONSTRUCTION" get networkpolicy refus-par-defaut >/dev/null 2>&1 || die 1 "politique réseau refus-par-defaut absente : les constructions auraient accès à tout le réseau"
  kc -n "$NS_CONSTRUCTION" get resourcequota quota >/dev/null 2>&1 || die 1 "quota de l'espace absent"
  [ "$(kc -n "$NS_CONSTRUCTION" get serviceaccount constructeur -o jsonpath='{.automountServiceAccountToken}' 2>/dev/null || true)" = false ] || die 1 "le compte constructeur monte un jeton Kubernetes"
  journal INFO "espace de construction vérifié (BuildKit $BK_VERSION figé par empreinte)"
}

role_constructeur() {
  a_le_role constructeur || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle constructeur dans l'inventaire"
  constructeur_image
  etape constructeur prerequis constructeur_prerequis
  etape constructeur espace constructeur_espace
  etape constructeur verification constructeur_verifier
}

purge_constructeur() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "supprimerait l'espace $NS_CONSTRUCTION (constructions en cours comprises)"; return 0; fi
  kc delete namespace "$NS_CONSTRUCTION" --ignore-not-found --wait=false >/dev/null
  journal INFO "espace $NS_CONSTRUCTION supprimé"
}
