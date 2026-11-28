#!/usr/bin/env bash
# Banc P0 reproductible (ENG-07, ENG-08, T0-03) : 7 machines virtuelles sur un hôte libvirt ≥ 64 Go de RAM.
# Usage : p0.sh creer|detruire|etat   — idempotent ; recréé de zéro par « detruire » puis « creer ».
# NON VÉRIFIÉ ici : le conteneur de développement n'a ni KVM ni libvirt. À exécuter sur l'hôte de laboratoire.
set -euo pipefail
IMAGE_URL=${IMAGE_URL:-https://cloud-images.ubuntu.com/releases/26.04/release/ubuntu-26.04-server-cloudimg-amd64.img}
IMAGE_SHA256=${IMAGE_SHA256:?empreinte de l image Ubuntu 26.04 requise (versions.lock, ADR-01)}
RESEAU=souverain-p0
DOSSIER=${DOSSIER:-/var/lib/libvirt/images/souverain-p0}
# nom:vcpu:mémoire Mo:disque Go:adresse (plan d'adressage INF-17, réseau de grappe 10.60.0.0/24)
MACHINES=(
  "poly-1:6:12288:80:10.60.0.11" "poly-2:6:12288:80:10.60.0.12" "poly-3:6:12288:80:10.60.0.13"
  "socle-1:2:4096:40:10.60.0.21" "socle-2:2:4096:40:10.60.0.22"
  "sauvegarde:2:6144:120:10.60.0.31" "observateur:1:2048:20:10.60.0.41"
)

reseau() {
  virsh net-info "$RESEAU" >/dev/null 2>&1 && return
  virsh net-define /dev/stdin <<XML
<network><name>$RESEAU</name><forward mode='nat'/><bridge name='virbr-sp0'/>
<ip address='10.60.0.1' netmask='255.255.255.0'/></network>
XML
  virsh net-autostart "$RESEAU" && virsh net-start "$RESEAU"
}

image() {
  mkdir -p "$DOSSIER"
  [ -f "$DOSSIER/base.img" ] || curl -sSfL -o "$DOSSIER/base.img" "$IMAGE_URL"
  echo "$IMAGE_SHA256  $DOSSIER/base.img" | sha256sum -c --quiet -
}

creer_machine() {
  IFS=: read -r nom vcpu mem disque ip <<<"$1"
  virsh dominfo "sp0-$nom" >/dev/null 2>&1 && return
  qemu-img create -q -f qcow2 -F qcow2 -b "$DOSSIER/base.img" "$DOSSIER/$nom.qcow2" "${disque}G"
  cat >"$DOSSIER/$nom.user-data" <<YAML
#cloud-config
hostname: $nom
ssh_pwauth: false
users: [{name: banc, groups: sudo, shell: /bin/bash, sudo: "ALL=(ALL) NOPASSWD:ALL", ssh_authorized_keys: ["$(cat "${CLE_PUBLIQUE:-$HOME/.ssh/id_ed25519.pub}")"]}]
YAML
  cat >"$DOSSIER/$nom.network" <<YAML
version: 2
ethernets: {eth0: {match: {name: "en*"}, addresses: [$ip/24], routes: [{to: default, via: 10.60.0.1}], nameservers: {addresses: [10.60.0.21, 10.60.0.22]}}}
YAML
  virt-install --name "sp0-$nom" --vcpus "$vcpu" --memory "$mem" --os-variant ubuntu24.04 --import \
    --disk "$DOSSIER/$nom.qcow2" --network network="$RESEAU" --graphics none --noautoconsole \
    --tpm backend.type=emulator,backend.version=2.0,model=tpm-crb --boot uefi,loader_secure=yes \
    --cloud-init user-data="$DOSSIER/$nom.user-data",network-config="$DOSSIER/$nom.network"
}

case ${1:-etat} in
  creer) reseau; image; for m in "${MACHINES[@]}"; do creer_machine "$m"; done ;;
  detruire) for m in "${MACHINES[@]}"; do n=sp0-${m%%:*}; virsh destroy "$n" 2>/dev/null || true; virsh undefine --nvram "$n" 2>/dev/null || true; done; rm -rf "$DOSSIER" ;;
  etat) virsh list --all | grep sp0- || echo "banc absent" ;;
  *) echo "usage : $0 creer|detruire|etat" >&2; exit 2 ;;
esac
