# ADR-38 — Mutualiseur de connexions PostgreSQL

Statut : accepté par délégation du MOA (2026-11-28), ratification attendue
Date : 2026-11-28
Source : erratum E-33

## Contexte

DAT-04 impose PgBouncer devant chaque grappe mutualisée, sans ADR.

## Décision

PgBouncer par la ressource Pooler de CloudNativePG (même opérateur qu'ADR-04), mode transaction.

La version exacte est figée dans `versions.lock`.

## Écarté

PgBouncer hors opérateur, Pgpool-II.
