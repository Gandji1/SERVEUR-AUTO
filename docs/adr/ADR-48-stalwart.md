# ADR-48 — Courriel interne

Statut : accepté par délégation du MOA (2026-11-28), ratification attendue
Date : 2026-11-28
Source : erratum E-33

## Contexte

ADR-28 : candidat Stalwart.

## Décision

Stalwart confirmé, aucun relais externe tant que D7 est différé.

La version exacte est figée dans `versions.lock`.

## Écarté

Postfix + Dovecot (deux composants).

## Renvoi

E-36 et D33 (directive du MOA du 2026-12-01) ouvrent un relais vers l'extérieur dans le **seul** service
Bridge, derrière le proxy de sortie de T5-01. Le présent ADR est inchangé dans son périmètre : Stalwart
n'acquiert aucun relais externe, et la preuve « aucun relais vers l'extérieur » de T5-03 reste exigée.
