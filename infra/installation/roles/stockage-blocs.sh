#!/usr/bin/env bash
# Rôle « stockage-blocs » (TDR §6.4, DAT-15, CLU-09, ADR-08) : Longhorn pour les volumes applicatifs, trois répliques de volume
# sur des nœuds (et des zones) distincts. Les disques de Longhorn ne sont créés QUE sur les machines porteuses de l'inventaire
# (machines[].donnees.porte contient « blocs »), chacune sur sa partition dédiée (machines[].donnees.partitions.blocs, montée
# par le MOA : l'installateur ne partitionne ni ne formate). Manifeste : publication amont figée par somme
# (infra/platform/longhorn/longhorn-v1.12.2.yaml.sha256), jamais modifiée ; réglages de placement : reglages.yaml.
# Prérequis machine (non figés dans versions.lock, décision MOA) : open-iscsi, nfs-common — contrôlés par preflight.sh.
# NON VÉRIFIÉ : Longhorn n'a jamais tourné ici (aucune grappe d'essai ne le porte) ; les images annexes du manifeste amont
# (moteur, gestionnaire d'instances, CSI) sont désignées par étiquette, seule celle de longhorn-manager est figée par empreinte.
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_STOCKAGE_BLOCS_UNITES=""
ROLE_STOCKAGE_BLOCS_FICHIERS=""
NS_LONGHORN=longhorn-system

blocs_prerequis() { donnees_prerequis blocs; }

blocs_etiquettes() {
  local p nom
  donnees_etiqueter blocs node.longhorn.io/create-default-disk=config
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "poserait sur chaque nœud porteur l'annotation node.longhorn.io/default-disks-config (disque = sa partition « blocs »)"
    return 0
  fi
  for p in $(donnees_porteurs blocs); do
    nom=${p%%=*}
    kc annotate node "$nom" --overwrite "node.longhorn.io/default-disks-config=$(blocs_disques "$nom")" >/dev/null
  done
}

# Disque Longhorn de la machine : sa partition « blocs » de l'inventaire (lue par le validateur, jamais écrite ici).
blocs_disques() { # machine → JSON
  local chemin
  chemin=$(python3 -I "$INSTALL_DIR/lib/inventaire.py" partition "$INVENTAIRE" "$INSTALL_DIR/inventaire.schema.json" "$1" blocs)
  printf '[{"path":"%s","allowScheduling":true}]' "$chemin"
}

blocs_manifeste() {
  local m=$DEPOT/infra/platform/longhorn/longhorn-v1.12.2.yaml somme v
  v=$(version_figee longhorn)
  [ "$v" = v1.12.2 ] || die "$E_VERSION" "versions.lock porte Longhorn $v, le manifeste figé du dépôt est v1.12.2 : figer le manifeste de la nouvelle version (ADR-08, ENG-01)"
  somme=$(cut -d' ' -f1 "$m.sha256")
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "vérifierait la somme de infra/platform/longhorn/longhorn-v1.12.2.yaml puis l'appliquerait (disques créés seulement sur les nœuds étiquetés)"
    return 0
  fi
  verifier_somme "$m" "$somme"
  donnees_rendre blocs 3 <"$m" | kc apply --server-side --force-conflicts -f - >/dev/null
  kc -n "$NS_LONGHORN" rollout status daemonset/longhorn-manager --timeout=900s >/dev/null
  kc -n "$NS_LONGHORN" rollout status deployment/longhorn-driver-deployer --timeout=600s >/dev/null
  journal INFO "Longhorn $v prêt"
}

blocs_reglages() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "appliquerait infra/platform/longhorn/reglages.yaml (anti-affinité stricte par nœud, préférence par zone)"
    return 0
  fi
  kc wait --for=condition=established crd/settings.longhorn.io --timeout=120s >/dev/null
  kc apply -f "$DEPOT/infra/platform/longhorn/reglages.yaml" >/dev/null
}

blocs_verifier() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "vérifierait : StorageClass longhorn à ${INV_BLOCS_REPLIQUES:-3} répliques, au moins ${INV_BLOCS_REPLIQUES:-3} nœuds Longhorn prêts"
    return 0
  fi
  local n r prets
  n=$(kc get storageclass longhorn -o jsonpath='{.parameters.numberOfReplicas}' 2>/dev/null || true)
  [ "$n" = "$INV_BLOCS_REPLIQUES" ] || die 1 "StorageClass longhorn : numberOfReplicas « $n », $INV_BLOCS_REPLIQUES exigées (TDR §6.4)"
  prets=0
  for r in $(donnees_porteurs blocs); do
    if [ "$(kc -n "$NS_LONGHORN" get nodes.longhorn.io "${r%%=*}" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)" = True ]; then prets=$((prets + 1)); fi
  done
  [ "$prets" -ge "$INV_BLOCS_REPLIQUES" ] || die 1 "Longhorn : $prets nœud(s) prêt(s) pour $INV_BLOCS_REPLIQUES répliques"
  journal INFO "Longhorn : StorageClass à $n répliques, $prets nœuds prêts"
}

role_stockage_blocs() {
  a_le_role stockage-blocs || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle stockage-blocs dans l'inventaire"
  [ -n "${INV_BLOCS_REPLIQUES:-}" ] || die "$E_INVENTAIRE" "bloc donnees.blocs absent de l'inventaire"
  donnees_alertes
  etape stockage-blocs prerequis blocs_prerequis
  etape stockage-blocs etiquettes blocs_etiquettes
  etape stockage-blocs manifeste blocs_manifeste
  etape stockage-blocs reglages blocs_reglages
  etape stockage-blocs verification blocs_verifier
}

purge_stockage_blocs() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "autoriserait la suppression de Longhorn (réglage deleting-confirmation-flag) puis retirerait le manifeste ; TOUS les volumes sont perdus"; return 0; fi
  kc -n "$NS_LONGHORN" patch settings.longhorn.io deleting-confirmation-flag --type merge -p '{"value":"true"}' >/dev/null
  kc delete -f "$DEPOT/infra/platform/longhorn/longhorn-v1.12.2.yaml" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  journal INFO "Longhorn retiré : volumes et données perdus"
}
