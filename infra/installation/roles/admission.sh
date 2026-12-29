#!/usr/bin/env bash
# Rôle « admission » (SEC-11, APP-11 à APP-15, E-28, ADR-32) : Kyverno (publication amont figée par somme, rendue par
# infra/platform/admission/kyverno/rendre.mjs : images par empreinte de versions.lock, webhook limité aux espaces de locataires,
# trois réplicas) et les politiques d'admission (politique-locataires.yaml : signatures cosign, registres admis, limites).
# Échec fermé : tant qu'AUCUNE clé cosign du MOA n'est posée (kube-system/souverain-cles-cosign, cle-1 à cle-3, posées par le plan de
# contrôle, jamais par l'installateur : ENG-10), aucune image de locataire n'est admise. Prérequis du serveur de contrôle : Node et
# les dépendances du dépôt (rendre.mjs importe « yaml »). Les ConfigMaps de clés et de registres ne sont créées que si elles
# manquent : une clé déjà posée n'est jamais réécrite.
# NON VÉRIFIÉ : le comportement sur machines réelles ; l'arrêt PROPRE de Kyverno retire ses webhooks (admission ouverte,
# infra/platform/admission/README.md, décision 6) ; Zot et step-ca de production ne sont pas déployés.
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_ADMISSION_UNITES=""
ROLE_ADMISSION_FICHIERS=""
NS_KYVERNO=kyverno
KYVERNO_REPLICAS=${SOUVERAIN_KYVERNO_REPLICAS:-3}

admission_prerequis() {
  local s
  for s in kyverno kyverno-pre kyverno-background kyverno-cleanup kyverno-reports; do version_figee "$s" >/dev/null; done
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "contrôlerait que la grappe répond et que Node (avec la dépendance « yaml » du dépôt) peut rendre le manifeste Kyverno"
    return 0
  fi
  kc get --raw /readyz >/dev/null 2>&1 || die "$E_PREREQUIS" "la grappe ne répond pas : installer et démarrer le rôle serveur-controle d'abord"
  command -v node >/dev/null 2>&1 || die "$E_PREREQUIS" "node absent : le manifeste Kyverno est rendu par infra/platform/admission/kyverno/rendre.mjs (Node de versions.lock [node] et « npm ci » dans le dépôt, ou manifeste rendu ailleurs et déposé)"
  (cd "$DEPOT" && node --input-type=module -e "await import('yaml')") >/dev/null 2>&1 ||
    die "$E_PREREQUIS" "la dépendance « yaml » du dépôt est introuvable : lancer « npm ci » dans le dépôt avant le rôle admission"
}

admission_kyverno() {
  local ici=$DEPOT/infra/platform/admission/kyverno d
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "vérifierait la somme de kyverno-1.20.0.yaml puis appliquerait le manifeste rendu par rendre.mjs ($KYVERNO_REPLICAS réplicas du contrôleur d'admission, images par empreinte)"
    return 0
  fi
  (cd "$DEPOT" && sha256sum -c --quiet infra/platform/admission/kyverno/kyverno-1.20.0.yaml.sha256) || die "$E_SOMME" "somme de contrôle fausse pour kyverno-1.20.0.yaml : publication amont refusée"
  node "$ici/rendre.mjs" --replicas "$KYVERNO_REPLICAS" | kc apply --server-side --force-conflicts -f - >/dev/null
  for d in kyverno-admission-controller kyverno-background-controller kyverno-cleanup-controller kyverno-reports-controller; do
    kc -n "$NS_KYVERNO" rollout status "deployment/$d" --timeout=600s >/dev/null
  done
  journal INFO "Kyverno prêt"
}

admission_politiques() {
  local f=$DEPOT/infra/platform/admission/politique-locataires.yaml nom
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "poserait les ConfigMaps souverain-registres-admis et souverain-cles-cosign si elles manquent (jamais réécrites), puis appliquerait les politiques d'admission"
    return 0
  fi
  for nom in souverain-registres-admis souverain-cles-cosign; do
    kc -n kube-system get configmap "$nom" >/dev/null 2>&1 && continue
    donnees_extraire --kind ConfigMap --nom "$nom" <"$f" | kc create -f - >/dev/null
  done
  donnees_extraire --sauf-kind ConfigMap <"$f" | kc apply --server-side --force-conflicts -f - >/dev/null
  kc wait --for=condition=Ready=true imagevalidatingpolicies.policies.kyverno.io/souverain-signatures-images --timeout=120s >/dev/null 2>&1 || true
}

admission_verifier() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "vérifierait : les quatre contrôleurs prêts, la politique de signatures présente, les clés cosign posées (alerte sinon : aucune image admise)"
    return 0
  fi
  local dep prets cle
  for dep in kyverno-admission-controller kyverno-background-controller kyverno-cleanup-controller kyverno-reports-controller; do
    prets=$(kc -n "$NS_KYVERNO" get deployment "$dep" -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)
    [ "${prets:-0}" -ge 1 ] || die 1 "Kyverno : $dep sans réplique prête"
  done
  kc get imagevalidatingpolicies.policies.kyverno.io souverain-signatures-images >/dev/null 2>&1 || die 1 "politique souverain-signatures-images absente"
  cle=$(kc -n kube-system get configmap souverain-cles-cosign -o jsonpath='{.data.cle-1}' 2>/dev/null || true)
  if [ -z "$cle" ]; then
    journal ALERTE "aucune clé cosign posée (kube-system/souverain-cles-cosign) : Kyverno refuse TOUTE image de locataire (échec fermé, SEC-11) jusqu'à la pose des clés du MOA par le plan de contrôle"
  fi
  journal INFO "Kyverno et politiques d'admission prêts"
}

role_admission() {
  a_le_role admission || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle admission dans l'inventaire"
  etape admission prerequis admission_prerequis
  etape admission kyverno admission_kyverno
  etape admission politiques admission_politiques
  etape admission verification admission_verifier
}

purge_admission() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "retirerait Kyverno et ses politiques : l'admission des images signées cesse (SEC-11)"; return 0; fi
  node "$DEPOT/infra/platform/admission/kyverno/rendre.mjs" --replicas "$KYVERNO_REPLICAS" | kc delete -f - --ignore-not-found --wait=false >/dev/null 2>&1 || true
  journal ALERTE "Kyverno retiré : plus aucune image de locataire n'est vérifiée"
}
