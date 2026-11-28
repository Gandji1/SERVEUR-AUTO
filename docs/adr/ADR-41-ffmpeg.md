# ADR-41 — Transcodage

Statut : accepté par délégation du MOA (2026-11-28), ratification attendue
Date : 2026-11-28
Source : erratum E-33

## Contexte

§10.4 cite FFmpeg sans ADR.

## Décision

FFmpeg dans des tâches isolées à priorité basse, file à concurrence bornée (APP-07).

La version exacte est figée dans `versions.lock`.

## Écarté

Services de transcodage en ligne (INV-01).
