# RELAIS — travail coordonné « à la chaîne » entre le coordinateur et Edmond

Tenu par le **coordinateur uniquement** (Edmond ne modifie pas ce fichier : il rend compte dans `retour-edmond.md`).
Dernière mise à jour : 2026-12-29, après fusion de `edmond/reprise` jusqu'à `b033eae`.
Ce fichier **prime** sur l'ordre des lots du §2 de `CONSIGNES-EDMOND.md` (E1 à E4 passent après la chaîne ci-dessous).

## Le principe : une chaîne, pas deux chantiers parallèles

Chaque maillon prend en **entrée** ce que le précédent a **fusionné** dans `ccr-5fc13b2f-msja0i`, et laisse en **sortie** un livrable que
le suivant peut utiliser sans le refaire. Aucun maillon n'écrit dans les fichiers d'un autre maillon actif.

**À chaque début de maillon (Edmond)** :
```
git fetch origin
git merge origin/ccr-5fc13b2f-msja0i      # récupère tout ce que le coordinateur a fusionné et poussé
```
puis relis ce fichier : l'état de chaque maillon y est à jour. Si l'entrée dont tu as besoin n'est pas `FINI`, **ne la refais pas** :
passe au maillon indépendant suivant et note-le dans `retour-edmond.md`.

**À chaque fin de maillon (Edmond)** : portes, push de `edmond/<maillon>`, section datée dans `retour-edmond.md` avec la ligne
`Maillon <n> : FINI, commit <sha>` (ou `EN COURS`, `BLOQUÉ : <raison>`). Le coordinateur fusionne, passe les portes, étend `ATTENDU`,
pousse, puis met à jour la colonne « État » ci-dessous. Tu merges alors son travail au début du maillon suivant.

## La chaîne (ordre d'exécution)

| N° | Maillon | Qui | Entrée requise | Sortie (livrable) | Migrations | État |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Dépôt et déploiement du code : formats (dossier, zip, tar, fichiers), sans limite de taille, code et base liés en une paire, construction BuildKit sans privilèges, retour arrière de la paire (APP-05, APP-06) | coordinateur (agent h44) | — | routes de dépôt multipartie, déploiement par paire, rôle `constructeur`, `docs/exploitation/depot-de-code.md` | 0114-0116 | **FINI, fusionné et poussé** |
| 2 | Back-office de maintenance (tableau, fenêtres, paquet de diagnostic sans secret) et dispositions IA : jeton à portée réduite, propositions de changement à approbation humaine, kit `poste-amelioration/` | coordinateur (agent h45) | — | routes `/maintenance/*`, jeton de poste, circuit de proposition, `docs/exploitation/maintenance-assistee-par-ia.md` | 0117-0119 | **FINI, fusionné et poussé (voir « Sorties disponibles »)** |
| 3 | **P0-2 — pont de courriel dans les deux sens** : récepteur SMTP entrant derrière une interface (aucun composant choisi), contrôles SPF/DKIM/DMARC du courrier entrant, taille et débit, anti-abus, refus journalisés ; lien avec le courriel interne (T5-03, Stalwart ADR-48) via `LivraisonInterne`. **Le verrou D33 reste fermé** | **Edmond** | — (indépendant des maillons 1 et 2) | récepteur entrant testé avec un émetteur SMTP local, `docs/exploitation/pont-courriel.md` complété | 0120-0124 | À FAIRE (maintenant) |
| 4 | **P0-1 (étapes 1 à 3) — erratum brouillon, réglages éditables, plan de contrôle sans effet sur les sites** : brouillon d'erratum dans `docs/errata/` (« Approuvé par » VIDE) ; table `reglages_plateforme` + routes `GET/PUT /settings` (droit `plateforme.configurer`, validation par `reglages.json`, audit, retour à la valeur précédente) ; essai INV-08 : l'API et le panneau arrêtés, un site d'essai continue de répondre | **Edmond** | — (indépendant des maillons 1 et 2) | routes + écran « Réglages » (un commit séparé dans `apps/web`) + essai INV-08 | 0125-0129 | À FAIRE (juste après le 3) |
| 5 | Fusion des maillons 1 et 2 : portes, ADM-12, `ATTENDU`, archives reconstruites | coordinateur | maillons 1 et 2 `FINI` | branche `ccr-5fc13b2f-msja0i` à jour, **annonce « PRÊT pour le maillon 6 » dans ce fichier** | — | **FINI : PRÊT pour le maillon 6** |
| 6 | **P0-1 (étapes 4 et 5) — évolution de la plateforme à chaud** : déploiement progressif de l'API et du panneau (deux instances, sonde, retour arrière automatique, zéro requête perdue) en **réutilisant** la mécanique de paire et de retour arrière du maillon 1 ; parcours « faiblesse constatée → branche → banc d'essai → portes → déploiement progressif signé » pour un agent IA, en **réutilisant** le jeton de poste, le diagnostic et le circuit de proposition du maillon 2 ; `docs/exploitation/evolution-du-code.md` et une commande unique qui enchaîne les portes | **Edmond** | maillons 1, 2 et 5 `FINI` (merge de `ccr-5fc13b2f-msja0i`) | déploiement à chaud de la plateforme prouvé par essai, document, commande unique | 0135-0139 | **À FAIRE : entrées prêtes (maillons 1, 2 et 5 FINIS)** |
| 7 | Vérification indépendante par lot, `plan/statut.csv`, installateurs reconstruits avec nouvelles sommes, push `master` et `claude/elegant-goldberg-xlyv60` | coordinateur | maillon 6 `FINI` | livraison finale | — | EN ATTENTE |
| 8 | Lots restants dans cet ordre : E1 support et abus (0130-0134 libres si tu les prends avant le 6), E3 appels et notifications, E4 trous de preuve de tolérance aux pannes puis exécutants | Edmond (en attente du maillon 5 ou en renfort) | selon le lot | selon `CONSIGNES-EDMOND.md` §2 | voir §2 | APRÈS 7, ou si tu attends |

Règle d'attente : si tu es bloqué par un maillon non `FINI`, tu prends E1 (support et abus) ou E4 (A2, trous de preuve), qui n'ont
aucune dépendance, en tenant tes plages de migrations ; tu le notes dans `retour-edmond.md`.

## Qui possède quels fichiers (aucune écriture croisée)

- **Coordinateur (maillons 1, 2, 5, 7)** : `apps/api/src/domaine/{source-deploiement,depots-archive-site,archive-zip,construction-git,publication-image,migration-application,applications}.ts`,
  `apps/api/src/http/sites-statiques.ts`, `apps/api/src/infra/{statique-env,jobs-k8s}.ts`, `apps/web/src/portail/`, `clients/agent/`,
  `infra/livraison/`, `infra/installation/`, nouveaux fichiers de maintenance et de poste d'amélioration, `contracts/openapi.yaml` (fusion),
  `serveur.ts`, `principal.ts`, `plan/statut.csv`, `tests/integration/plateforme.test.ts` (`ATTENDU`).
- **Edmond (maillons 3, 4, 6, 8)** : fichiers du pont de courriel (`apps/api/src/{domaine,infra,http}/pont-courriel*.ts`,
  `apps/api/src/outils/pont-courriel.ts`), réglages de plateforme (nouveaux fichiers), essai INV-08, écran « Réglages » et écrans de ses
  lots dans `apps/web/src/ecrans/` (un fichier par écran), ses migrations.
- **Partagés (une ligne ou un bloc daté, jamais plus)** : `serveur.ts` (liste des contrôleurs), `openapi.yaml` (tes routes), `principal.ts`
  (ta variable), `docs/suivi/coordination.md` (ton bloc daté), `infra/installation/reglages.json` (tes entrées). Les conflits sont
  résolus par le coordinateur en gardant les deux côtés.

## Notes de coordination

- **Sommes des archives** : Edmond a reconstruit les installateurs avec Go 1.27.5 et obtient d'autres sommes que le coordinateur (Go 1.24.7).
  Les constructions dépendent de la chaîne présente. Seules les archives construites par le coordinateur au maillon 7 sont des livrables ;
  ne diffuse pas les tiennes.
- **Node** : Edmond a mis Node 26 en remplacement dans `/opt/node22/bin`. C'est local à sa session ; ne le commite pas.
- **Priorités du MOA** : `docs/suivi/priorites-p0.md` (P0-1, P0-2) fait foi pour le contenu des maillons 3, 4 et 6. Les décisions qu'il
  liste (niveau de modification du code depuis le panneau, signature d'un déploiement à chaud, IA autorisées, adresse publique du pont,
  levée du verrou D33, signature d'E-36) restent au MOA : ne les tranche pas.
- **Plages de migrations** : coordinateur 0114-0119 ; Edmond 0120-0139 selon le tableau ; aucune autre.

## Sorties disponibles (à réutiliser, ne pas refaire)

### Maillon 2 — FINI (commit de fusion sur `ccr-5fc13b2f-msja0i`)
Pour le maillon 6 (parcours IA, commande unique des portes, `evolution-du-code.md`) :
- **Jeton de poste** : `POST /maintenance/postes` avec `{nom, portees: ['poste:lire','poste:proposer'], dureeHeures (1 à 168, défaut 24), motif,
  confirmer: true}` (droit `poste_amelioration.gerer`, super-administrateur). Le jeton `pst_…` n'est montré qu'une fois. Révocation :
  `POST /maintenance/postes/{id}/actions/revoquer`. Le jeton est refusé (401) sur toutes les routes de plateforme ; il ne peut ni approuver ni appliquer.
- **Lecture** : `Authorization: Bearer pst_…` sur `GET /poste/etat`, `/poste/diagnostic` (en-tête `x-diagnostic-empreinte` = SHA-256 du JSON
  canonique ; aucun secret, adresses privées masquées), `/poste/changements`, `/poste/jeton`.
- **Proposition** : `POST /poste/propositions` (`Idempotency-Key` UUID ; corps `{titre, description, cible: application|parametre|manifeste|infrastructure,
  empreinte: 'sha256:<64 hex>', diagnosticEmpreinte?}`) → changement `DEMANDEE`, origine `poste_amelioration`, qui suit ensuite les étapes
  humaines habituelles `/changes/*` (seconde approbation, journal scellé). Suivi humain : `GET /maintenance/propositions`.
- **Scripts du kit** (`infra/livraison/poste-amelioration/`, copiés dans l'archive d'administration) : `recuperer-diagnostic.sh`,
  `proposer-changement.sh` (calcule l'empreinte par `sha256sum` du fichier de contenu : réutilisable tel quel pour une branche ou un correctif),
  `commandes-portes.txt`, `CLAUDE.md.exemple`. Variables : `SOUVERAIN_API_URL`, `SOUVERAIN_POSTE_JETON_FICHIER` (mode 0600).
  Codes de sortie : 2 configuration, 3 empreinte non concordante, 4 jeton ou portée refusés, 5 échec.
- **Documents** : `docs/exploitation/maintenance-assistee-par-ia.md` (principe) et `back-office-maintenance.md`. **Reste à écrire (maillon 6)** :
  la commande unique qui enchaîne les portes et `docs/exploitation/evolution-du-code.md`.
- **Maintenance** (utile pour tes essais de déploiement à chaud) : fenêtres de maintenance (page 503 par site avec `Retry-After`),
  redémarrage progressif d'un service (`POST /maintenance/services/{nom}/actions/redemarrer`, pause de 120 s entre redémarrages),
  `GET /maintenance/tableau`. Non défini dans le dépôt : le droit Kubernetes de l'API sur `deployments` et `statefulsets` (décision du MOA).

### Maillon 1 — FINI (fusionné, `0776edc`)
Pour le maillon 6 (déploiement progressif de l'API et du panneau) : la mécanique de paire (code, base) est dans
`apps/api/src/domaine/paire-code-base.ts` ; preuve dans `tests/sources/paire-code-base.test.ts`.
- **Point d'entrée** : `deployerPaire(pool, cible, versions, etapes, options)`. Erreurs : `BACKUP_FAILED`, `MIGRATION_FAILED`, `HEALTH_FAILED`, `PAIR_DESYNC`.
- **Cible plateforme** : `CiblePaire {organisationId?, applicationId?, composant?}` (`applicationId` XOR `composant`) ; `{ composant: 'api' }` pour l'API ;
  `'panneau'` par analogie (non testé). **Versions** : `VersionsPaire {code, schema}`.
- **Étapes à brancher** : `EtapesPaire {sauvegarder?, migrer, demarrer, sonde, observer?, retablirCode, retablirBase}` (`observer` renvoie la version qui répond
  réellement ; sans lui la désynchronisation n'est pas détectée). **Options** : `OptionsPaire {migrationAtomique?, deploiementNumero?, depotCodeId?, depotBaseId?}`.
- **Autres** : `ouvrirPaire`, `activerPaire`, `paireActive`, `pairesDe` ; table `paires_deploiement` (états PREPAREE, MIGREE, ACTIVE, REMPLACEE, ECHEC,
  RETOUR_EN_COURS ; une seule ACTIVE par cible).
- **Migrations** : 0114 et 0115 prises par ce maillon ; **0116 réservée au coordinateur. `priorites-p0.md` cite « migration ≥ 0114 » pour
  `reglages_plateforme` : utilise la plage 0125-0129 du tableau.**
- Dépôt de code (formats, taille, BuildKit) : `docs/exploitation/depot-de-code.md`. Décisions §G de `decisions-moa-a-signer.md`.
