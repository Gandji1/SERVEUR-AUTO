# ADR-40 — Chiffrement des secrets dans Git

Statut : accepté par délégation du MOA (2026-11-28), ratification attendue
Date : 2026-11-28
Source : erratum E-33

## Contexte

SEC-02 cite SOPS et age sans ADR.

## Décision

SOPS + age ; clés de déchiffrement sur les serveurs de contrôle et dans le coffre du MOA.

La version exacte est figée dans `versions.lock`.

## Écarté

Sealed Secrets (lié à une grappe), Vault (composant lourd de plus).
