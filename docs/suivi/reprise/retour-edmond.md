# Retour d'Edmond (état au 2026-12-29, à tenir à jour à chaque push)

1. **Branche et dernier commit** : `edmond/reprise` (base `ccr-5fc13b2f-msja0i` au commit `d78f78f`). Dernier commit poussé : voir
   `git log -1 origin/edmond/reprise`. Rien n'est poussé sur `master`, `claude/elegant-goldberg-xlyv60` ni `ccr-5fc13b2f-msja0i`
   (consigne du MOA : branches `edmond/*` seulement, tant que le coordinateur ne dit pas le contraire).
2. **Terminé** : installateurs reconstruits (sommes différentes de la note : commit et Go 1.27.5 au lieu de 1.24.7, cause exacte non
   établie) ; essais ENG-05 (`tests/depot/portes.test.ts` 28/28) et ENG-09 (`migrations-compatibles.test.ts` 24/24) rendus
   indépendants des migrations et exigences ajoutées depuis ; DNS-10 conciliée avec le pont (`noms.test.ts` 48/48) ; doc CLU-02
   à jour (17 tables) ; lint des exemples `modeles/techniques/exemples`. Portes : prettier, eslint (dépôt entier), tsc, trace.py
   (74 faites, 0 anomalie) verts.
3. **Commencé, non fini** : voir `docs/suivi/priorites-p0.md` (P0-1 administration configurable et évolution sans arrêt des sites ;
   P0-2 pont de courriel dans les deux sens). État de chaque sous-tâche dans ce fichier, §« Ce qui reste ».
4. **Suite complète** : lancée avec Node 26 ; résultat dans la section « Résultat de la suite complète » ci-dessous quand elle est
   terminée. Échecs attendus (environnement) : Keycloak (quay.io bloqué), cosign, osv-scanner, paquets rpm/MSI, image debian, banc
   `autonomie`. Tout autre rouge est une régression.
5. **Migrations prises** : aucune par ce compte depuis la reprise. Libres : 0089, 0094, 0114 et suivantes. **Variables ajoutées** : aucune.
6. **Décisions du MOA** : celles de `docs/suivi/decisions-moa-a-signer.md` plus celles de `docs/suivi/priorites-p0.md`
   (niveau de modification du code depuis le panneau, signature d'un déploiement à chaud, IA autorisées, adresse publique du pont,
   levée du verrou D33, signature d'E-36).
7. **Sous-agents encore en cours** : voir la section « Agents » ci-dessous (vide si aucun).
8. **Premier geste pour reprendre** : `git fetch && git checkout edmond/reprise && bash infra/dev/docker.sh` ; Node 26 requis
   (installé dans `/opt/node22/bin` par remplacement, ancien Node en `*.22`) ; config vitest locale hors dépôt (retirer
   `globalSetup` Keycloak : voir note §5) ; puis traiter `docs/suivi/priorites-p0.md` dans l'ordre.

## Résultat de la suite complète
(à remplir)

## Agents
(à remplir)
