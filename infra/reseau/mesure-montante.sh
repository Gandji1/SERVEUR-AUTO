#!/usr/bin/env bash
# PRF-04 — mesure de la capacité montante d'une région, une liaison à la fois.
# Usage : mesure-montante.sh <région> <liaison> <adresse-locale-de-la-liaison> <serveur-iperf3> [séries] [secondes]
#   Lance « iperf3 -c <serveur> -B <adresse> -t <secondes> --json » (le client ENVOIE : sens montant) et range
#   chaque sortie brute dans mesures/<région>/<liaison>-<n>.json. Le serveur iperf3 doit être une machine du MOA
#   hors de la région (INV-01) : aucune adresse n'est écrite ici.
# Agrégation : contracts/src/montant.ts (capaciteMontanteRegion) lit ces sorties telles quelles.
# Valeurs par défaut (3 séries de 30 s) : PROVISOIRES, absentes du TDR — à faire trancher par le MOA.
# STATUT : non vérifié sur matériel. Ce script n'a jamais tourné sur une liaison réelle ; l'essai
# tests/infra/capacite.test.ts n'exerce que l'agrégation, sur des sorties FABRIQUÉES.
set -euo pipefail

if [ "$#" -lt 4 ]; then
  echo "usage : $0 <région> <liaison> <adresse-locale> <serveur-iperf3> [séries] [secondes]" >&2
  exit 64
fi
region="$1" liaison="$2" adresse="$3" serveur="$4" series="${5:-3}" duree="${6:-30}"

case "$region$liaison" in *[!a-z0-9-]*) echo "région et liaison : a-z, 0-9 et « - » seulement" >&2; exit 64 ;; esac
case "$series$duree" in *[!0-9]*) echo "séries et secondes : entiers" >&2; exit 64 ;; esac
command -v iperf3 >/dev/null || { echo "iperf3 absent : mesure impossible (non vérifié)" >&2; exit 69; }

dossier="mesures/$region"
mkdir -p "$dossier"
for n in $(seq 1 "$series"); do
  iperf3 -c "$serveur" -B "$adresse" -t "$duree" --json >"$dossier/$liaison-$n.json"
  echo "série $n/$series de la liaison $liaison enregistrée"
done
