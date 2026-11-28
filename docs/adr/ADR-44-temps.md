# ADR-44 — Source de temps

Statut : accepté par délégation du MOA (2026-11-28), ratification attendue
Date : 2026-11-28
Source : erratum E-33

## Contexte

INF-08, AUT-15 sans ADR.

## Décision

chrony sur les socles, récepteur GNSS + oscillateur de référence, rejet des sauts (E-29).

La version exacte est figée dans `versions.lock`.

## Écarté

ntpd, systemd-timesyncd (pas de serveur).
