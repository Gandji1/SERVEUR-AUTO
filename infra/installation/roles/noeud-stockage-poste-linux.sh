#!/usr/bin/env bash
# Rôle « noeud-stockage-poste-linux » (ADR-07, INV-06) : un poste Linux (amd64 ou arm64) REJOINT la grappe d'objets Garage existante.
# Même technologie, même version et même empreinte que les instances de la grappe (versions.lock : [garage-poste], sommes amd64 et arm64
# figées par le MOA, sinon refus « version à figer par le MOA »). Données DANS le dossier déclaré, capacité DÉCLARÉE (jamais plus que
# l'espace libre mesuré), secret RPC de la grappe fourni par le MOA, jetons du nœud tirés sur place. Sans super-utilisateur : service
# systemd utilisateur + loginctl enable-linger ; avec : unité système. Ne porte ni k3s ni PostgreSQL. Logique : lib/poste.sh.
# NON VÉRIFIÉ : systemd d'un poste réel, arm64 (voir tests/infra/installation-poste.test.ts pour ce qui est exécuté).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_NOEUD_STOCKAGE_POSTE_LINUX_UNITES=""
ROLE_NOEUD_STOCKAGE_POSTE_LINUX_FICHIERS=""

role_noeud_stockage_poste_linux() { POSTE_SYSTEME=linux poste_role noeud-stockage-poste-linux; }
purge_noeud_stockage_poste_linux() { poste_desinstaller; }
