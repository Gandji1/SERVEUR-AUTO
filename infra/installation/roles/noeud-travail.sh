#!/usr/bin/env bash
# Rôle « noeud-travail » : agent k3s qui rejoint la grappe SOUS ADMISSION (CLU-04, E-20, inscription-noeuds.md) :
# teinte souverain.internal/non-admis (NoExecute) et étiquette d'identité souverain.internal/noeud imposées au
# démarrage ; le plan de contrôle lève la teinte après approbation de l'empreinte (TPM) par le super-administrateur.
# Le jeton d'amorçage k3s (usage unique, 1 h) est remis par le plan de contrôle APRÈS approbation ; le MOA le
# dépose hors dépôt dans /etc/souverain/secrets/jeton-amorcage-k3s juste avant de lancer ce rôle.
# NON VÉRIFIÉ : jonction sur machine réelle ; attestation TPM (non livrée, voir inscription-noeuds.md).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_NOEUD_TRAVAIL_UNITES="k3s-agent"
ROLE_NOEUD_TRAVAIL_FICHIERS="/etc/rancher/k3s/config.yaml /etc/rancher/k3s/registries.yaml /etc/rancher/k3s/token /etc/systemd/system/k3s-agent.service"

noeud_binaire() { k3s_binaire; }
noeud_registres() { k3s_registres; }

noeud_config() {
  local ref=$DEPOT/lab/banc/k3s-agent-config.yaml
  grep -q '^server: https://10.60.0.10:6443' "$ref" || die "$E_VERSION" "configuration de référence $ref modifiée (server) : adapter l'installateur (ENG-01)"
  [ -n "$INV_NOEUD_ID" ] || die "$E_INVENTAIRE" "identifiant d'inscription du nœud absent (bloc noeud.id)"
  {
    sed "s#^server: https://10.60.0.10:6443#server: https://$INV_VIP:6443#" "$ref"
    printf '# --- posé par infra/installation pour %s : admission imposée (E-20) ---\n' "$INV_MACHINE"
    printf 'node-name: %s\nnode-ip: %s\n' "$INV_MACHINE" "$INV_ADRESSE"
    printf 'node-label:\n  - souverain.internal/noeud=%s\n' "$INV_NOEUD_ID"
    printf 'node-taint:\n  - souverain.internal/non-admis=true:NoExecute\n'
    # Jonction à une grille en service (./installer joindre) : déclarations du nœud, vérifiées par le serveur de contrôle contre le
    # registre des codes avant tout rôle de stockage (admettre-machine). Aucun secret : zone, rôles, capacité déclarés.
    if [ -n "${SOUVERAIN_JONCTION_ID:-}" ]; then
      printf '  - souverain.internal/jonction=%s\n  - souverain.internal/zone-declaree=%s\n  - souverain.internal/roles-declares=%s\n' \
        "$SOUVERAIN_JONCTION_ID" "$SOUVERAIN_JONCTION_ZONE" "$SOUVERAIN_JONCTION_ROLES"
      [ -z "${SOUVERAIN_JONCTION_CAPACITE:-}" ] || [ "$SOUVERAIN_JONCTION_CAPACITE" = - ] || printf '  - souverain.internal/capacite-declaree=%s\n' "$SOUVERAIN_JONCTION_CAPACITE"
    fi
  } | ecrire_fichier /etc/rancher/k3s/config.yaml 0600
}

noeud_jeton() {
  local src
  src=$(secret_fourni jeton-amorcage-k3s "jeton d'amorçage remis par le plan de contrôle après approbation du nœud (usage unique, 1 h)")
  if [ "$SIMULER" = 1 ]; then journal SIMULER "installerait /etc/rancher/k3s/token depuis $src (0600, non affiché)"
  else ecrire_fichier /etc/rancher/k3s/token 0600 <"$(chemin "$src")"; fi
}

noeud_unite() { k3s_unite agent; }

noeud_demarrer() {
  service_converger k3s-agent
}

role_noeud_travail() {
  a_le_role noeud-travail || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle noeud-travail dans l'inventaire"
  etape noeud-travail binaire noeud_binaire
  etape noeud-travail registres noeud_registres
  etape noeud-travail configuration noeud_config
  etape noeud-travail unite noeud_unite
  # Le jeton est consommé au démarrage : dernier contrôle, juste avant de démarrer (il expire en 1 h).
  etape noeud-travail jeton noeud_jeton
  etape noeud-travail demarrage noeud_demarrer
}
