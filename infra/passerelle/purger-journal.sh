#!/bin/sh
# PKI-08 : conservation limitée des journaux d'accès — toute LIGNE est supprimée au plus tard `conservation` (720 h)
# après son écriture, y compris sur un site peu fréquenté et dans une archive compressée.
#
# Pourquoi pas la date de modification : Caddy date l'archive tournée (.gz) de l'instant de la ROTATION, qui suit la
# dernière ligne d'un délai quelconque (site silencieux) ; et une purge par « dernière ligne » garderait la première
# ligne d'un fichier jusqu'à la durée d'un fichier de plus. Ici l'âge d'un fichier est celui de sa PREMIÈRE ligne
# (champ « ts » du journal JSON, archives lues par gzip -dc) : un fichier part quand sa première ligne a atteint
# `conservation − période de purge`. Toute ligne, au plus récente que la première, part donc au plus tard à
# `conservation`, la période de purge comprise. Le fichier actif (acces.log) est vidé de la même façon : Caddy l'ouvre en
# ajout, le vider est sans risque pour ses écritures suivantes. Un fichier sans ligne datée (vide, texte étranger) est
# jugé sur sa date de modification, faute de mieux ; un fichier vide est supprimé.
#
# Environnement : DOSSIER_JOURNAL (défaut /var/log/passerelle), DERNIERE_VALIDE (lit roll_keep_for, défaut 720 h),
# PERIODE_PURGE (secondes entre deux passages, défaut 3600 : la même valeur que demarrer.sh), MAINTENANT (secondes
# depuis l'époque ; horloge injectée pour les essais, défaut l'heure réelle).
set -eu
DOSSIER_JOURNAL=${DOSSIER_JOURNAL:-/var/log/passerelle}
DERNIERE_VALIDE=${DERNIERE_VALIDE:-/data/derniere-valide.caddyfile}
PERIODE_PURGE=${PERIODE_PURGE:-3600}
heures=720
if [ -s "$DERNIERE_VALIDE" ]; then
  lu=$(sed -n 's/.*roll_keep_for \([0-9][0-9]*\)h.*/\1/p' "$DERNIERE_VALIDE" | head -n 1)
  [ -z "$lu" ] || heures=$lu
fi
maintenant=${MAINTENANT:-$(date +%s)}
limite=$((maintenant - heures * 3600 + PERIODE_PURGE))

# Première ligne datée d'un fichier (secondes entières), vide si aucune.
premiere_ts() {
  { case $1 in *.gz) gzip -dc "$1" ;; *) cat "$1" ;; esac; } 2>/dev/null | head -n 1 |
    sed -n 's/^{[^{}]\{0,200\}"ts":\([0-9]\{9,11\}\)[.,}].*/\1/p; s/^{[^{}]\{0,200\}"ts":\([0-9]\{9,11\}\)$/\1/p' | head -n 1
}

# Vrai si le fichier a dépassé la limite : par sa première ligne, sinon par sa date de modification.
perime() {
  ts=$(premiere_ts "$1" || true)
  if [ -z "$ts" ]; then ts=$(stat -c %Y "$1"); fi
  [ "$ts" -le "$limite" ]
}

for f in "$DOSSIER_JOURNAL"/acces-*; do
  [ -f "$f" ] || continue
  if [ ! -s "$f" ] || perime "$f"; then rm -f "$f"; fi
done
actif="$DOSSIER_JOURNAL/acces.log"
if [ -s "$actif" ] && perime "$actif"; then : > "$actif"; fi
