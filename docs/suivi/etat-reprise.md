# État de reprise (15 décembre 2026) — à lire avant de continuer

Rédigé à l'arrêt manuel des agents. « Fait » = test exécuté ; tout ce qui n'est pas exécuté est « non vérifié ».
Aucun champ « Approuvé par / Validé par / Ratifiée par » n'a été rempli.

## Intégré dans `ccr-5fc13b2f-msja0i`
c1 (T2-13 sites statiques), c2 (T2-14 changements, préproduction), c3 (T2-15 suspension, consommation), d1 (SEC-11 : travail commité à l'arrêt),
d2 (DNS-18 d, migration 0043 titulaire), e1 (T2-11 moteur), f1 (T2-05 passerelles, migration 0040), g1 (T2-08/T2-07, migration 0041),
branches d'Edmond `T3-05`, `t3-13`, `T3-14`.
Statut : 66 exigences faites sur 287 (voir `plan/statut.csv`).

## Non fusionné : `origin/edmond/t2-04` (+ `t2-12`, déjà contenue)
Conflits avec `applications.ts`, `serveur.ts`, `principal.ts`, `infra/grappe/config-simulation.mjs`, `infra/grappe/simulation.sh`.
À rebaser par Edmond sur cette branche, ou à fusionner à la main.

## Travail des agents arrêtés en cours : patchs dans `docs/suivi/reprise/`
Chaque patch s'applique (`git apply`) sur la branche `agent-<code>` à sa base indiquée ; puis `git merge` de `ccr-5fc13b2f-msja0i` et conflits à résoudre en gardant les deux côtés. Rien n'y est prouvé : les portes n'ont pas été rejouées sur ces patchs.

| Patch | Base | Objet |
|---|---|---|
| `c1.patch` | `c3c2df7` | T2-13 tests faibles |
| `c2.patch` | `c3c2df7` | T2-14 routes changements |
| `c3.patch` | `c3c2df7` | T2-15 câblage |
| `d1.patch` | `c3c2df7` | SEC-11 Kyverno |
| `f1.patch` | `00009fe` | T2-05 PKI-07/SEC-10 |
| `g1.patch` | `ebf90f8` | T2-08 corrections |

## Défauts connus à corriger (vérifications indépendantes, branche intégrée)
- **T2-08 (REFUSÉ)** : DAT-12 quota doublé au remplacement d'une clé confirmée ; INV-04 un objet confirmé peut être supprimé quand une promotion concurrente rencontre la purge ; envois fractionnés non bornés (plusieurs `uploadId`) ; `ConfigApi.medias` jamais renseigné dans `principal.ts` (les routes `/media/*` répondent 503, la purge ne démarre pas) ; faux positif « MZ » ; `POST …/media/uploads` sans `idempotent()`. Patch g1.
- **T2-05 (PKI-07, SEC-10 REFUSÉES)** : la migration 0040 retire l'INSERT sur `routes_passerelle` sans redonner `hote_amont` et `statique` (publication d'un site statique cassée) ; planificateur facultatif et non testé dans `principal.ts` ; `repertoiresAcmeInternes` jamais renseigné ; l'identité de l'approbateur n'est pas liée à une authentification (route HTTP absente) ; plafond `duree_max_secondes` à poser par le MOA ; test « 25 Mio » instable (ECONNRESET). Patch f1.
- **T2-13/ADR-20/APP-07** : tests faibles (mutations V1, V2, P5, P6, E1 survivent). Patch c1.
- **T2-14** : aucune route HTTP pour `changements.ts`. Patch c2. **T2-15** : `reconcilierSuspensions` et les collecteurs ne sont branchés dans aucun processus ; bornes de `lireMesures` et `releveConsommation` différentes. Patch c3.
- **SEC-11** : décision D39 (barre D35) et installation de Kyverno non terminées ; la grappe partagée n'a pas Kyverno, donc les essais de grappe de T2-11, T2-13, T2-15 sont **non vérifiés**. Patch d1.
- **DNS-18** : (d) corrigé par d2 (commit 06cc32d), à re-vérifier indépendamment. DNS-07 : trois parties requises (D38), non terminé.
- **DAT-17** : recensement iovalkey contournable (mutation M10) ; rien n'est branché ; 256 Mo / allkeys-lru à valider par le MOA.
- Tests non rejoués isolément avec succès : trois tests DNS (DNS-15 secondaire isolé, DNS-12, DNS-11 E-35) ; `tests/socle` (codeberg.org bloqué) ; la suite Keycloak (quay.io bloqué).

## Pour reprendre
1. `git fetch && git checkout ccr-5fc13b2f-msja0i` ; Docker : `bash infra/dev/docker.sh` ; grappe : `infra/grappe/simulation.sh creer` sous `flock /tmp/grappe.lock`.
2. Appliquer les patchs ci-dessus dans l'ordre g1, f1, c1, c2, c3, d1 (conflits probables dans `principal.ts`, `serveur.ts`, `applications.ts`).
3. Re-vérification indépendante (agent `verificateur`) avant tout changement de `plan/statut.csv`.
4. Restant : T3-03, L3 (47 exigences), L4 à L7 (matériel, tests longs).

## Vérification indépendante de la fusion Edmond (T2-04, T2-12) — ACCEPTÉ SOUS RÉSERVE
PKI-05, PKI-06, CLU-09, PRF-04 restent `a_faire` (aucune n'est refusée) :
1. PKI-06 : le câblage de `POST /extensions` n'est prouvé que par des tests Keycloak (`echeances`, `plateforme`), non exécutés ici (quay.io bloqué) : à rejouer avec Keycloak.
2. PKI-05 (site, 10 jours) : aucune alerte de site réelle (source des certificats de site à désigner, ENG-11). PRF-04 : sans `limits.bandwidthMbps` aucune évaluation, alors que le déploiement applique 10 Mbit/s par défaut (décision MOA : compter le défaut ou rendre le plafond obligatoire) ; verrou consultatif de région non couvert par un test ; aucune péremption des mesures ; débit réel d'une liaison non mesuré (matériel).
3. CLU-09 : étalement par zone en `DoNotSchedule` non éprouvé sur le vrai ordonnanceur (`tests/grappe/placement-zones.test.ts` à rejouer) ; aucun code ne pose l'étiquette de zone ; cas « zéro zone étiquetée » non testé ; Longhorn `replica-zone-soft-anti-affinity=true` à ratifier.
4. PKI-05 : seuil 180 jours de la racine vient d'E-18 §4 (appliqué par délégation, ratification attendue).
