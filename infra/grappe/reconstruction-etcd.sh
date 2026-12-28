#!/usr/bin/env bash
# CLU-22 (T3-09) : instantané etcd HORS grappe, perte du quorum, reconstruction depuis l'instantané. Version de la
# GRAPPE D'ESSAI k3d (serveurs = conteneurs) ; la procédure d'exploitation correspondante (serveurs réels, systemd)
# est infra/grappe/reconstruction-quorum.md. Ne s'applique QU'À une grappe PRIVÉE : la grappe partagée
# souverain-grappe-essai est refusée. Usage :
#   reconstruction-etcd.sh instantane <grappe> <dossier-hors-grappe>   instantané + empreinte (manifeste JSON)
#   reconstruction-etcd.sh perdre     <grappe>                           détruit le quorum ET les données etcd
#   reconstruction-etcd.sh restaurer  <grappe> <dossier-hors-grappe>   contrôle l'empreinte, restaure, rejoint
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="$PWD/.outils/bin:$PATH"
IMAGE=mirror.gcr.io/rancher/k3s:v1.36.6-k3s1
BUSYBOX=mirror.gcr.io/library/busybox:1.37.0
cmd=${1:?commande}; NOM=${2:?grappe}; DOSSIER=${3:-}
[ "$NOM" != souverain-grappe-essai ] || { echo "refus : la grappe d'essai partagée n'est jamais modifiée" >&2; exit 3; }
serveur() { echo "k3d-$NOM-server-$1"; }
SRV=/var/lib/rancher/k3s/server
case $cmd in
  instantane)
    [ -n "$DOSSIER" ] || exit 2
    mkdir -p "$DOSSIER"
    docker exec "$(serveur 0)" k3s etcd-snapshot save --name h22 >/dev/null
    nom=$(docker exec "$(serveur 0)" sh -c "ls -t $SRV/db/snapshots | head -1")
    docker cp "$(serveur 0):$SRV/db/snapshots/$nom" "$DOSSIER/instantane.db"
    # Adresse du membre etcd (les pairs d'etcd sont désignés par adresse) : la reprise doit la retrouver.
    docker inspect -f "{{(index .NetworkSettings.Networks \"k3d-$NOM\").IPAddress}}" "$(serveur 0)" > "$DOSSIER/adresse-serveur-0"
    somme=$(sha256sum "$DOSSIER/instantane.db" | cut -d' ' -f1)
    printf '{"instantane":"instantane.db","sha256":"%s"}\n' "$somme" > "$DOSSIER/manifeste.json"
    echo "$somme"
    ;;
  perdre)
    # Deux serveurs sur trois perdus : le quorum (2/3) n'existe plus ; puis les données etcd des trois disparaissent.
    docker stop "$(serveur 1)" "$(serveur 2)" "$(serveur 0)" >/dev/null
    docker pull -q "$BUSYBOX" >/dev/null
    for i in 0 1 2; do docker run --rm --volumes-from "$(serveur $i)" "$BUSYBOX" sh -c "rm -rf $SRV/db $SRV/tls $SRV/cred $SRV/token $SRV/agent-token"; done
    ;;
  restaurer)
    [ -n "$DOSSIER" ] || exit 2
    attendu=$(sed -n 's/.*"sha256":"\([0-9a-f]*\)".*/\1/p' "$DOSSIER/manifeste.json")
    observe=$(sha256sum "$DOSSIER/instantane.db" | cut -d' ' -f1)
    # L'instantané n'est jamais restauré sans que son empreinte concorde avec celle relevée à la sauvegarde.
    [ -n "$attendu" ] && [ "$attendu" = "$observe" ] || { echo "refus : empreinte de l'instantané différente" >&2; exit 4; }
    jeton=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(serveur 0)" | sed -n 's/^K3S_TOKEN=//p')
    [ -n "$jeton" ] || { echo "refus : jeton de la grappe introuvable" >&2; exit 5; }
    adresse=$(cat "$DOSSIER/adresse-serveur-0")
    [ -n "$adresse" ] || { echo "refus : adresse du membre etcd inconnue" >&2; exit 6; }
    # Reprise sur le premier serveur : réinitialisation d'etcd à un membre depuis l'instantané (--cluster-reset).
    docker run --rm --volumes-from "$(serveur 0)" --network "k3d-$NOM" --ip "$adresse" -v "$(cd "$DOSSIER" && pwd):/instantane:ro" \
      -e "K3S_TOKEN=$jeton" --entrypoint /bin/k3s "$IMAGE" server --config /etc/rancher/k3s/config.yaml \
      --cluster-reset --cluster-reset-restore-path=/instantane/instantane.db >"$DOSSIER/reset.log" 2>&1
    # Le serveur reprend l'adresse du membre etcd restauré, comme un serveur réel redémarré.
    docker network disconnect "k3d-$NOM" "$(serveur 0)"
    docker network connect --ip "$adresse" "k3d-$NOM" "$(serveur 0)"
    docker start "$(serveur 0)" >/dev/null
    for _ in $(seq 1 60); do docker exec "$(serveur 0)" kubectl get nodes >/dev/null 2>&1 && break; sleep 3; done
    docker exec "$(serveur 0)" kubectl get nodes >/dev/null
    # Les autres serveurs rejoignent UN À UN (etcd vide, données déjà effacées par « perdre ») : deux jonctions
    # simultanées se disputent l'ajout de membre.
    for i in 1 2; do
      docker start "$(serveur $i)" >/dev/null
      for _ in $(seq 1 100); do
        docker exec "$(serveur 0)" kubectl get node "$(serveur $i)" --no-headers 2>/dev/null | grep -q ' Ready ' && break
        sleep 3
      done
    done
    ;;
  *) echo "usage : $0 instantane|perdre|restaurer <grappe> [dossier]" >&2; exit 2 ;;
esac
