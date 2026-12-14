#!/bin/sh
# PKI-08 : conservation limitée des journaux d'accès, EFFECTIVE même pour un site peu fréquenté.
# Caddy (module de journal) tourne à l'âge (roll_interval) et purge les fichiers tournés (roll_keep_for), mais
# seulement à une écriture : un site silencieux garderait son dernier fichier indéfiniment. Ce passage, relancé
# chaque heure par demarrer.sh, supprime les fichiers tournés plus vieux que la conservation et vide le fichier
# actif quand sa dernière écriture (sa date de modification) est plus vieille que la conservation : toutes ses
# lignes le sont alors. Le fichier actif est ouvert en ajout par Caddy : le vider est sans risque.
# Environnement : DOSSIER_JOURNAL (défaut /var/log/passerelle), DERNIERE_VALIDE (lit roll_keep_for, défaut 720 h).
set -eu
DOSSIER_JOURNAL=${DOSSIER_JOURNAL:-/var/log/passerelle}
DERNIERE_VALIDE=${DERNIERE_VALIDE:-/data/derniere-valide.caddyfile}
heures=720
if [ -s "$DERNIERE_VALIDE" ]; then
  lu=$(sed -n 's/.*roll_keep_for \([0-9][0-9]*\)h.*/\1/p' "$DERNIERE_VALIDE" | head -n 1)
  [ -z "$lu" ] || heures=$lu
fi
minutes=$((heures * 60))
find "$DOSSIER_JOURNAL" -maxdepth 1 -type f -name 'acces-*' -mmin "+$minutes" -exec rm -f {} +
actif="$DOSSIER_JOURNAL/acces.log"
if [ -s "$actif" ] && [ -n "$(find "$actif" -maxdepth 0 -mmin "+$minutes")" ]; then : > "$actif"; fi
