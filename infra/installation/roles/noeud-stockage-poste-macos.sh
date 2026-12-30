#!/usr/bin/env bash
# Rôle « noeud-stockage-poste-macos » (ADR-07, INV-06) : Garage tourne dans la machine virtuelle COLIMA (moteur Linux désigné par le MOA,
# s'appuie sur Lima), avec le MÊME binaire Linux que les autres nœuds (même version, même empreinte) ; données dans un dossier macOS
# partagé avec la machine virtuelle. Ce rôle est celui que installer-noeud-macos.sh lance DANS Colima ; le moteur, le démarrage
# automatique (LaunchAgent) et le partage du dossier sont le travail de ce script. Logique commune : lib/poste.sh.
# NON VÉRIFIÉ : macOS réel et Colima (aucun Mac ici).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_NOEUD_STOCKAGE_POSTE_MACOS_UNITES=""
ROLE_NOEUD_STOCKAGE_POSTE_MACOS_FICHIERS=""

role_noeud_stockage_poste_macos() { POSTE_SYSTEME=macos poste_role noeud-stockage-poste-macos; }
purge_noeud_stockage_poste_macos() { poste_desinstaller; }
