# ADR-54 — Modèles formels : TLA+ et TLC

Statut : accepté par délégation du MOA (2026-11-28), exécution de TLC autorisée par le MOA le 2026-11-28
Date : 2026-11-28
Source : plan §6, V6 et §6.1 ; ticket T0-05

## Contexte

Le plan impose des modèles formels des protocoles concurrents (M1 à M6) avant le code concerné, vérifiés
sans contre-exemple dans des bornes déclarées.

## Décision

TLA+ vérifié par TLC, construction `tla2tools-1a92ec7` (seule distribution nommée hors GitHub, inaccessible
ici), figée par empreinte SHA-256 et vérifiée à l'installation. Chaque modèle a une configuration sabotée
qui doit produire un contre-exemple (`make -f Makefile.projet modeles`). Chaque invariant est repris en test
de propriétés sur l'implémentation au ticket propriétaire ; M1 a en plus un jumeau exécutable
(`tests/modeles/`), dont l'espace d'états (874) concorde avec TLC.

Dette : remplacer la construction nocturne par une version publiée et signée dès qu'un miroir est
accessible (T3-11, miroir interne).

## Écarté

Alloy (moins adapté aux propriétés de vivacité) ; Apalache (distribution GitHub seulement).
