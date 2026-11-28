# Verrouillage de sécurité — liste tenue au fil des lots, appliquée au lot L6

Consigne du MOA (2026-11-28) : la sécurité est **conçue et testée dès maintenant** ; ce qui est un confort de
développement reste ouvert pour l'aperçu, et se verrouille à la fin. Règles :

1. Les invariants INV-01 à INV-09, les contrôles de droits (ADM-01), le cloisonnement des locataires, la
   validation des entrées et les garde-fous du dépôt ne sont **jamais** assouplis, même en développement.
2. Seul le **profil `dev`** porte des conforts ; le profil `prod` **refuse de démarrer** si un réglage `dev`
   est présent (test exigé à chaque composant qui lit le profil).
3. Chaque confort ajouté est inscrit ci-dessous **au moment où il est créé**, avec son test de refus en `prod`.

## Conforts du profil `dev` (à retirer ou bloquer en `prod`)

| Confort | Introduit | Contrôle en `prod` | État |
|---|---|---|---|
| Données de démonstration et source temps réel simulée du panneau (`apps/web/src/donnees/demonstration.ts`), bandeau « Aperçu » | T1-10, 2026-11-28 | Remplacées par l'API au ticket T1-09 ; le build de production refusera ce module (test à écrire en T1-09) | ouvert |

## Verrous à poser au lot L6 (dette de sécurité connue)

| Verrou | Raison | Ticket |
|---|---|---|
| Protection de la branche `main` : revue obligatoire des propriétaires (CODEOWNERS), intégration continue verte obligatoire, poussée forcée et suppression interdites | Plan §4 : seule frontière réelle avec le bac à sable et l'absence d'identifiants | À activer par le MOA dans les réglages GitHub dès maintenant (action humaine) |
| Actions de l'intégration continue épinglées par empreinte (`actions/checkout`, `actions/upload-artifact`) | Chaîne d'approvisionnement : une étiquette peut être déplacée | T6-02 |
| Bascule de l'intégration continue vers la forge du MOA (Forgejo, ADR-19) | INV-01 : la construction de production ne dépend d'aucun service tiers | T3-11 |
| Base de failles osv-scanner servie hors ligne depuis le miroir interne | INV-01, autonomie de la construction | T3-11 |
| Signature cosign de chaque image et de chaque lot de reconstruction | SEC-11, AUT-13 | T2-10, T3-11 |
| Audit de sécurité par un tiers qualifié | SEC-08 | T6-02 |
