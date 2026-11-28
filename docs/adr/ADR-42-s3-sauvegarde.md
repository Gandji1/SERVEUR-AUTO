# ADR-42 — S3 du site de sauvegarde

Statut : accepté par délégation du MOA (2026-11-28), ratification attendue
Date : 2026-11-28
Source : erratum E-33

## Contexte

BAK-05 et l'annexe B.2 visent un dépôt S3 distant non désigné.

## Décision

Garage à un nœud sur ZFS, clés d'écriture sans suppression, purge exécutée sur le site (E-25).

La version exacte est figée dans `versions.lock`.

## Écarté

MinIO (dépôt archivé, ADR-07), un second produit S3 (INV-06).
