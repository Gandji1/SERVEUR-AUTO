# ADR-45 — Adresse virtuelle de l'API et des passerelles

Statut : accepté par délégation du MOA (2026-11-28), ratification attendue
Date : 2026-11-28
Source : erratum E-33

## Contexte

CLU-13 et PKI-09 exigent une adresse virtuelle ; servicelb est désactivé.

## Décision

keepalived (VRRP) sur les serveurs de contrôle et sur les passerelles.

La version exacte est figée dans `versions.lock`.

## Écarté

kube-vip (dépendance au plan de contrôle pour sa propre adresse), MetalLB (fonction plus large).
