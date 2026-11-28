---
name: porte
description: Contrôle la porte de sortie d'un lot (L0 à L7).
disable-model-invocation: true
argument-hint: "[lot, par exemple L2]"
---
Lot : $ARGUMENTS
1. Exécute `make verifier` puis `python3 tools/trace.py --porte $ARGUMENTS`.
2. Rejoue les tests TST du lot (plan, section des lots) sur le banc ; conserve les sorties dans preuves/.
3. Liste les défauts ouverts par gravité et les dérogations.
4. Conclus : OUVRIR ou NE PAS OUVRIR le lot suivant. La décision appartient au MOA.
Ne modifie aucun seuil, aucun test et aucun statut pour faire passer la porte.
