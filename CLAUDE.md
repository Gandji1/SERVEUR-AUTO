# SouverainNet — consignes

## Sources, par ordre de priorité
1. Errata approuvés : docs/errata/ (signés par le MOA, ou « appliqué par délégation » : voir
   docs/errata/README.md ; ne jamais remplir « Approuvé par » ni « Validé par » à la place du MOA)
   et décisions : docs/decisions/registre.md
2. TDR : docs/tdr/SouverainNet_TDR_v2.1.md (lire la section utile, pas tout le fichier)
3. Plan : docs/PLAN_EXECUTION.md
4. Décisions : docs/adr/

## Commandes
- Porte complète : `make verifier`
- Porte d'un lot : `python3 tools/trace.py --porte L2`
- Commandes du code : à ajouter ici et dans Makefile.projet au ticket T0-02

## Méthode
- Un ticket par session : `/ticket T1-05`. Fin de lot : `/porte L1`.
- « Fait » = exigence prouvée par un test exécuté (méthode T) ou une preuve signée.
- Ambiguïté, contradiction, composant à changer : arrêter et demander (ENG-11, ENG-01).

## Invariants (INV-01 à INV-09)
Machines du MOA uniquement ; résolution hors écosystème intacte ; aucun changement d'appareil sans
accord ; aucune écriture confirmée perdue ; une source de vérité ; une technologie et une couche de
réplication par fonction ; idempotence ; autonomie régionale ; accès de repli sans installation.

## Interdits
- Affaiblir, ignorer ou supprimer un test ; élargir un seuil sans ADR.
- Simuler une preuve de résilience (ENG-07).
- Toucher à la production, à des secrets réels ou aux clés (ENG-10).
- Déclarer réussi ce qui n'a pas été exécuté : écrire « non vérifié ».
