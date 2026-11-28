# ADR-53 — Notifications : un seul transport

Statut : accepté par délégation du MOA (2026-11-28), ratification attendue
Remplace : ADR-22
Date : 2026-11-28
Source : erratum E-19

## Contexte

ADR-22 retenait Web Push, qui s'appuie sur le relais de l'éditeur du navigateur : un relais tiers dans la
chaîne d'exécution, contraire à INV-01, qui prime (TDR l. 365). ADR-30 retenait en plus ntfy : deux
technologies pour une fonction (INV-06).

## Décision

ntfy avec UnifiedPush (ADR-30) est le seul transport des notifications, sans relais amont public. Sur une
plateforme sans UnifiedPush, la notification arrive par la connexion WebSocket de la page ouverte ; il n'y
a pas de notification à page fermée.

## Écarté

Web Push (INV-01) ; service de notification maison en plus de ntfy (INV-06).
