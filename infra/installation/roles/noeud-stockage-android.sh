#!/usr/bin/env bash
# Rôle « noeud-stockage-android » (ADR-07, INV-06) : un Android avec carte mémoire REJOINT la grappe d'objets Garage existante.
# Même technologie, même version et même empreinte que les instances de la grappe (versions.lock, section [garage-android] : la
# somme du binaire arm64 est figée par le MOA, sinon refus « version à figer par le MOA »). Données SUR la carte, capacité DÉCLARÉE
# (jamais plus que l'espace libre mesuré), secret RPC de la grappe fourni par le MOA, jetons du nœud tirés sur place.
# S'exécute dans Termux, sans accès super-utilisateur (installer-android.sh). Ne porte ni k3s ni PostgreSQL.
# NON VÉRIFIÉ : sur un Android réel (carte, batterie, réveil, Termux:Boot) et sur arm64 ; la logique est essayée avec un faux
# `uname`, des chemins d'essai et, pour la jonction, le binaire Garage x86_64 de la même version (tests/infra/installation-android.test.ts).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_NOEUD_STOCKAGE_ANDROID_UNITES=""
ROLE_NOEUD_STOCKAGE_ANDROID_FICHIERS=""

role_noeud_stockage_android() {
  a_le_role noeud-stockage-android || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle noeud-stockage-android dans l'inventaire"
  [ -n "${INV_ANDROID_CARTE:-}" ] || die "$E_INVENTAIRE" "bloc android absent de l'inventaire pour $INV_MACHINE"
  etape noeud-stockage-android prerequis android_prerequis
  etape noeud-stockage-android binaire android_binaire
  etape noeud-stockage-android secrets android_secrets
  etape noeud-stockage-android configuration android_configuration
  etape noeud-stockage-android scripts android_scripts
  etape noeud-stockage-android demarrage android_demarrer
  etape noeud-stockage-android jonction android_rejoindre
  etape noeud-stockage-android verification android_verifier
}

purge_noeud_stockage_android() { android_desinstaller; }
