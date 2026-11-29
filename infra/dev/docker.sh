#!/usr/bin/env bash
# Démarre le démon Docker s'il est arrêté (conteneur de développement redémarré), pour les tests
# d'intégration sur services réels (ENG-06, ENG-07). Sans effet si Docker répond déjà (intégration continue).
# Un fichier de verrou n'est retiré que si le processus qu'il désigne n'existe plus.
set -euo pipefail
docker info >/dev/null 2>&1 && exit 0
if [ "$(id -u)" -ne 0 ] || ! command -v dockerd >/dev/null; then
  echo "Docker requis et arrêté : démarrez-le (les tests d’intégration utilisent un vrai PostgreSQL, ENG-06)" >&2
  exit 1
fi
for f in /var/run/docker.pid /var/run/containerd/containerd.pid; do
  if [ -f "$f" ] && ! kill -0 "$(cat "$f")" 2>/dev/null; then rm -f "$f"; fi
done
nohup dockerd >/tmp/dockerd.log 2>&1 &
for _ in $(seq 1 30); do
  docker info >/dev/null 2>&1 && { echo "docker : démarré"; exit 0; }
  sleep 1
done
echo "docker : échec du démarrage (voir /tmp/dockerd.log)" >&2
exit 1
