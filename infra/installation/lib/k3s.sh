#!/usr/bin/env bash
# Fonctions k3s communes aux rôles serveur-controle et noeud-travail (ADR-02, CLU-01, CLU-04, CLU-13).
# Réutilise lab/banc/k3s-config.yaml et lab/banc/k3s-agent-config.yaml (configuration de référence) : seules
# l'adresse virtuelle et l'identité de la machine sont posées, jamais une valeur écrite ici en double.
# shellcheck shell=bash
# shellcheck disable=SC2034

k3s_version() { version_figee k3s; }

# Binaire publié, vérifié par la somme de la publication (sha256sum-amd64.txt, versions.lock) ET, si le MOA l'a
# relevée, par la somme déclarée dans l'inventaire.
k3s_binaire() {
  local v enc base tmp attendue reel annonce
  v=$(k3s_version)
  enc=${v//+/%2B}
  base=${INV_SOURCES_BINAIRES:-https://github.com/k3s-io/k3s/releases/download}
  if [ "$SIMULER" = 1 ]; then
    local sommes="publication"
    [ -z "$INV_K3S_SHA256" ] || sommes="publication et inventaire"
    journal SIMULER "récupérerait $base/$enc/k3s et sha256sum-amd64.txt, vérifierait la somme ($sommes), installerait /usr/local/bin/k3s ($v)"
    return 0
  fi
  tmp=$(mktemp -d)
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" RETURN
  recuperer "$base/$enc/k3s" k3s "$tmp/k3s"
  recuperer "$base/$enc/sha256sum-amd64.txt" sha256sum-amd64.txt "$tmp/sommes"
  attendue=$(awk '$2 == "k3s" || $2 == "*k3s" { print $1; exit }' "$tmp/sommes")
  [ -n "$attendue" ] || die "$E_SOMME" "sha256sum-amd64.txt de la publication ne cite pas le binaire k3s"
  if [ -n "$INV_K3S_SHA256" ] && [ "$INV_K3S_SHA256" != "$attendue" ]; then
    die "$E_SOMME" "somme k3s déclarée dans l'inventaire ($INV_K3S_SHA256) différente de celle de la publication ($attendue)"
  fi
  verifier_somme "$tmp/k3s" "$attendue"
  reel=$(somme_sha256 "$tmp/k3s")
  if [ -x "$(chemin /usr/local/bin/k3s)" ] && [ "$(somme_sha256 "$(chemin /usr/local/bin/k3s)")" = "$reel" ]; then
    journal INFO "k3s $v déjà installé (somme identique)"
  else
    mkdir -p "$(chemin /usr/local/bin)"
    install -m 0755 "$tmp/k3s" "$(chemin /usr/local/bin/k3s).nouveau"
    mv -f "$(chemin /usr/local/bin/k3s).nouveau" "$(chemin /usr/local/bin/k3s)"
    CHANGE=1
    journal INFO "k3s $v installé (somme $reel vérifiée)"
  fi
  local l
  for l in kubectl crictl ctr; do ln -sf k3s "$(chemin /usr/local/bin/$l)"; done
  # Le binaire installé annonce bien la version figée (un binaire d'essai factice n'a pas de version : seulement en arborescence d'essai).
  if [ -z "$RACINE" ]; then
    annonce=$("$(chemin /usr/local/bin/k3s)" --version 2>/dev/null || true)
    [[ "$annonce" == *"$v"* ]] || die "$E_VERSION" "le binaire k3s installé n'annonce pas la version figée $v"
  fi
}

k3s_registres() {
  # Aucune image n'est tirée d'ailleurs que du miroir interne du MOA (aucune source hors dépôts autorisés).
  {
    printf '# Écrit par infra/installation : tous les registres amont passent par le miroir interne du MOA.\nmirrors:\n'
    local h
    for h in docker.io ghcr.io quay.io registry.k8s.io; do
      printf '  %s:\n    endpoint:\n      - "https://%s"\n' "$h" "$INV_REGISTRE"
    done
    if [ -s "$SECRETS/ca-registre.pem" ] || [ "$SIMULER" = 1 ]; then
      printf 'configs:\n  "%s":\n    tls:\n      ca_file: %s/ca-registre.pem\n' "$INV_REGISTRE" "$SECRETS_LOGIQUE"
    fi
  } | ecrire_fichier /etc/rancher/k3s/registries.yaml 0600
}

k3s_unite() { # server|agent
  local mode=$1 genre=notify
  [ "$mode" = agent ] && genre="exec"
  ecrire_fichier "/etc/systemd/system/k3s$([ "$mode" = agent ] && echo -agent).service" 0644 <<UNIT
# Écrit par infra/installation. Configuration : /etc/rancher/k3s/config.yaml (référence lab/banc).
[Unit]
Description=k3s $mode (SouverainNet)
Documentation=https://k3s.io
Wants=network-online.target
After=network-online.target

[Install]
WantedBy=multi-user.target

[Service]
Type=$genre
KillMode=process
Delegate=yes
LimitNOFILE=1048576
LimitNPROC=infinity
LimitCORE=infinity
TasksMax=infinity
TimeoutStartSec=0
Restart=always
RestartSec=5s
ExecStartPre=-/sbin/modprobe br_netfilter
ExecStartPre=-/sbin/modprobe overlay
ExecStart=/usr/local/bin/k3s $mode
UNIT
}

# Attente de disponibilité (réel seulement) : délai en secondes, message clair à l'échec.
k3s_attendre() { # description commande… 
  local d=$1 delai=${K3S_DELAI:-300} t=0
  shift
  [ "$SIMULER" = 1 ] && { journal SIMULER "attendrait : $d (jusqu'à ${delai}s)"; return 0; }
  systemd_actif || { journal ALERTE "$d : attente ignorée (pas de systemd actif)"; return 0; }
  until "$@" >/dev/null 2>&1; do
    t=$((t + 5))
    [ "$t" -le "$delai" ] || die 1 "délai dépassé (${delai}s) : $d — voir journalctl -u k3s"
    sleep 5
  done
  journal INFO "$d : prêt"
}
