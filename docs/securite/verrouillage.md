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
| Exceptions de sortie pour essai (`exceptionsPourEssai`, garde de sortie des crochets) : seule 127.0.0.1 est admise, par les tests d'intégration | T1-08, 2026-11-29 | `controlerConfig` refuse le démarrage en `prod` (test « le profil prod refuse les conforts de développement ») | bloqué en prod, testé |
| Profil `dev` sans Valkey (limite de débit par instance) ni proxy de sortie (crochets en direct) | T1-08, 2026-11-29 | `controlerConfig` exige Valkey et le proxy de sortie (SVC-11) en `prod` (même test) | bloqué en prod, testé |
| Aperçu local (`infra/dev/apercu.sh`) : organisation, propriétaire et jeton de démonstration semés au démarrage, clés tirées au hasard, écoute sur 127.0.0.1 | T1-08, 2026-11-29 | `semerDemonstration` refusée hors du profil dev ; sans profil déclaré l'API démarre en prod et exige toute sa configuration (tests/depot/apercu.test.ts) | bloqué en prod, testé |
| Données de démonstration, source `SourceDemonstration` (saisies gardées dans le navigateur, mêmes règles que l'API) et source temps réel simulée du panneau (`apps/web/src/donnees/`), bandeau « Aperçu » | T1-10, 2026-11-28 | Remplacées par l'API au ticket T1-09 ; le build de production refusera ce module (test à écrire en T1-09) | ouvert |

## Verrous à poser au lot L6 (dette de sécurité connue)

| Verrou | Raison | Ticket |
|---|---|---|
| Protection de la branche `main` : revue obligatoire des propriétaires (CODEOWNERS), intégration continue verte obligatoire, poussée forcée et suppression interdites | Plan §4 : seule frontière réelle avec le bac à sable et l'absence d'identifiants | À activer par le MOA dans les réglages GitHub dès maintenant (action humaine) |
| Actions de l'intégration continue épinglées par empreinte (`actions/checkout`, `actions/upload-artifact`) | Chaîne d'approvisionnement : une étiquette peut être déplacée | T6-02 |
| Bascule de l'intégration continue vers la forge du MOA (Forgejo, ADR-19) | INV-01 : la construction de production ne dépend d'aucun service tiers | T3-11 |
| Base de failles osv-scanner servie hors ligne depuis le miroir interne | INV-01, autonomie de la construction | T3-11 |
| Signature cosign de chaque image et de chaque lot de reconstruction | SEC-11, AUT-13 | T2-10, T3-11 |
| Audit de sécurité par un tiers qualifié | SEC-08 | T6-02 |
| Adresse cliente derrière la passerelle : l'API ne fait confiance à aucun en-tête X-Forwarded-For (`trustProxy: false`) ; derrière Caddy, la limitation anonyme par adresse porterait sur la passerelle. Déclarer les seules adresses des passerelles comme mandataires de confiance | API-05, PKI-08 | T2-05 |
| Authentification OIDC (Keycloak, E-31) et matrice des droits (E-32) : d'ici là, seuls les jetons d'API authentifient ; une route sans portée déclarée est refusée | ADM-01, SEC-07 | T1-09 |
| Sécurité au niveau des lignes (RLS) sur `organisation_id`, contexte posé par `transaction()` : aujourd'hui le cloisonnement tient aux clauses WHERE de l'API (relecture T1-08, S3-6) | ADM-01, INV-01 | T1-09 |
| Intégrité des messages Valkey (ACL par rôle, TLS) : un client Valkey compromis pourrait injecter des événements dans les flux temps réel (relecture T1-08, S4-10) | API-06, ADM-10 | T2-03 |
| Rotation du secret d'un crochet avec double signature pendant 24 h (le contrat le prévoit ; l'opération de rotation n'est pas encore exposée) | API-06 | T2-11 |
| Propriétaire de la base en production : jamais superutilisateur (un superutilisateur peut `SET session_replication_role = replica` et contourner déclencheurs et contraintes) | ADM-11, ADM-12, ADM-13 | T2-03 |
