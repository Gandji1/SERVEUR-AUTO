#!/usr/bin/env bash
# Rôle « noeud-stockage-poste-windows » (ADR-07, INV-06) : Garage tourne DANS WSL2 (fonction native de Microsoft, aucun logiciel tiers),
# avec le MÊME binaire Linux que les autres nœuds (même version, même empreinte) ; données sur le disque Windows déclaré (/mnt/…).
# Ce rôle est celui que installer-noeud-windows.ps1 lance DANS la distribution WSL2 ; la tâche planifiée Windows, la vérification de WSL2 et
# la distribution sont le travail du script PowerShell. Logique commune : lib/poste.sh. NON VÉRIFIÉ : Windows réel et WSL2 (aucun ici).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_NOEUD_STOCKAGE_POSTE_WINDOWS_UNITES=""
ROLE_NOEUD_STOCKAGE_POSTE_WINDOWS_FICHIERS=""

role_noeud_stockage_poste_windows() { POSTE_SYSTEME=windows poste_role noeud-stockage-poste-windows; }
purge_noeud_stockage_poste_windows() { poste_desinstaller; }
