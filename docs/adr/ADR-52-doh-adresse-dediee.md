# ADR-52 — Aiguillage du DNS chiffré sur 443

Statut : accepté par délégation du MOA (2026-11-28), ratification attendue
Date : 2026-11-28
Source : erratum E-33

## Contexte

§5.4 : « adresse dédiée ou relais selon le nom ».

## Décision

Adresse IP dédiée aux résolveurs dnsdist ; aucun aiguillage par SNI dans Caddy (pas de double terminaison TLS).

La version exacte est figée dans `versions.lock`.

## Écarté

Aiguillage par SNI.
