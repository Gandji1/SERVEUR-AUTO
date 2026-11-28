# ADR-50 — Fournisseur d'identité unique

Statut : accepté par délégation du MOA (2026-11-28), ratification attendue
Date : 2026-11-28
Source : erratum E-33

## Contexte

ADR-27 : candidat Keycloak ; ADM-02 décrivait une seconde identité (INV-06).

## Décision

Keycloak, trois realms, émetteur public unique, compte de secours scellé dans l'API (E-31).

La version exacte est figée dans `versions.lock`.

## Écarté

Authentification maison dans l'API (doublon).
