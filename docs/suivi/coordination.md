# Coordination de deux comptes Claude Code (état au 2026-12-14 19:50 UTC)

Deux comptes travaillent en parallèle sur ce dépôt : le compte principal (« PRINCIPAL ») et le compte d'Edmond
(« EDMOND »). Le PRINCIPAL examine tout et est seul à pousser sur `master`, `claude/elegant-goldberg-xlyv60` et
`ccr-5fc13b2f-msja0i`. EDMOND ne pousse QUE sur des branches `edmond/<ticket>`. Aucune production réelle n'est
jamais touchée (ENG-10) : « pousser » veut dire pousser les branches du dépôt.

## Règles communes (inchangées)
- Sources par priorité : errata/décisions > TDR > PLAN > ADR. Réponses en français, brèves, factuelles.
- « fait » = exigence prouvée par un test exécuté ; un vérificateur indépendant (agent `verificateur`) doit l'accepter
  AVANT toute modification de `plan/statut.csv`. Jamais « Approuvé par » / « Validé par » rempli. Écrire « non vérifié ».
- Ne jamais affaiblir un test, élargir un seuil, simuler une résilience, toucher secrets ou production.
- Ne pas modifier : `.claude/**`, `Makefile`, `tools/trace.py`, `tools/reqlib.py`, `docs/tdr/**`,
  `plan/exigences.csv`, `plan/tdr.sha256`. Une migration commitée ne se modifie jamais.
- Délégation : agents Sonnet (un par sous-tâche), puis vérificateur indépendant. Portes : `npx eslint --max-warnings 0 .`,
  `npx prettier --check .`, `npx tsc -b`, `python3 tools/trace.py`.
- Avant d'attaquer : relire ce fichier, `git fetch`, lister ce qui reste, ne pas refaire ce qui est fait ou en cours.

## Réservation (qui attaque quoi) — ne pas toucher aux tickets de l'autre compte
Numéros de migration : PRINCIPAL 0035 à 0049 ; EDMOND 0050 à 0079.

| Ticket | Propriétaire | État |
|---|---|---|
| T2-01/T2-02 (noms, DNS), DNS-18/19, DNS-07, CLU-02 | PRINCIPAL | corrections en cours (agent d2) |
| T2-05 passerelles | PRINCIPAL | corrections en cours (f1) |
| T2-07 MariaDB, T2-08 objets/médias | PRINCIPAL | corrections à lancer (g1) |
| T2-09 cache | PRINCIPAL | corrigé, à revérifier |
| T2-10 admission, SEC-11 (retour à Kyverno) | PRINCIPAL | en cours (d1) |
| T2-11 moteur de déploiement | PRINCIPAL | corrections en cours (e1) |
| T2-13 modèles/statique/antivirus, T2-14 changements, T2-15 suspension/mesure | PRINCIPAL | en cours (c1, c2, c3) |
| T2-04 autorités de certification (PKI 01, 02, 04→06, 10) | EDMOND | libre |
| T2-12 capacité et placement (CLU 09→11, 15→17 ; DAT 18 ; PRF 04) | EDMOND | libre |
| T3-05 supervision (OBS 01→06) | EDMOND | libre |
| T3-14 migrations compatibles (ENG-09) | EDMOND | libre |
| T3-13 correctifs et détection à l'exécution (SEC 04, 12) | EDMOND | libre, après T3-05 |
| T3-03 sauvegardes (BAK 01, 02, 04, 07, 08) | PRINCIPAL | T2-11 fusionné ; en cours (agent h1) |
| T3-02 tolérance aux pannes (CLU 12, 21 ; INV 04) | PRINCIPAL | après correction T2-08 (g4) |
| T3-01 extension/retrait de nœuds (CLU 05, 06 ; EXP 08) | EDMOND ou libre | repris par l'agent h3 (branche agent-h3) ; ne pas toucher serveur.ts, principal.ts, applications.ts, passerelles.ts |
| T4-*, T5-*, T6-*, T7-* | non commencés | après L3 ; plusieurs exigent du matériel, des appareils, 72 h ou 30 jours réels |

Fichiers sensibles partagés (ne les modifier qu'en bloc minimal et séparé, signaler dans le rapport) :
`apps/api/src/principal.ts`, `apps/api/src/http/serveur.ts`, `contracts/souverain.schema.json`, `versions.lock`.

## Décisions en attente du MOA (ne pas les trancher)
Module `caddy-ratelimit` ; stockage de certificats partagé entre passerelles ; EAB ; « deux passerelles actives » ;
PKI-03 (DNS-01 du TDR contre http-01 d'E-18) ; politique du cache partagé (instance dédiée ou `noeviction`) ;
champ `sessions` du manifeste ; délais de la charte JUR-01 ; constructeur Git d'APP-03 ; valeur de péremption de la base de failles hors ligne.
SEC-11 : le MOA a délégué le choix (retour à Kyverno), ratification attendue.
SEC-10 : plafond de durée des dérogations du pare-feu (`parametres_derogation.duree_max_secondes`, migration 0040) : aucune
valeur par défaut, aucune source du TDR ni des errata ne la fixe ; tant que le MOA ne l'a pas posée (propriétaire des tables),
toute approbation est refusée (échec fermé voulu). Voir infra/passerelle/README.md.
SEC-11 (D39, ratification vide) : arrêt propre de Kyverno qui ouvre l'admission (droits d'arrêt, alerte) ; plafond de débit 100M par pod ;
portage des deux politiques natives CLU-04 et CLU-08 vers Kyverno (INV-06) ; détails dans `infra/platform/admission/README.md`.
DNS-18 (d), sous-domaines : tout sous-domaine `xn--` est refusé sous une extension alignée (homographes punycode), ce qui peut
restreindre des IDN légitimes — à valider par le MOA ; la grammaire d'étiquette (2 à 63 car., ni `--`, une lettre) y est aussi appliquée.
T2-07 (MariaDB) : une base en « lecture seule » (sanction de quota E-30) conserve DELETE et DROP, pour que le locataire puisse
redescendre sous le quota ; E-30 dit seulement « lecture seule » — écart à trancher par le MOA (voir infra/platform/mariadb/README.md).
T2-08 (médias) : (1) plafonds par application, par locataire et par fichier (`SOUVERAIN_MEDIAS_PLAFOND_*`, `SOUVERAIN_MEDIAS_FICHIER_MAX`) :
aucune valeur n'est posée dans le code, le MOA les fixe ; (2) provisionnement des compartiments `c-<application>` / `q-<application>` et
de leurs clés Garage (DAT-09, une clé par application et par compartiment) : aucun composant ne les crée encore, l'exploitation fournit le
fichier `SOUVERAIN_MEDIAS_CLES` — convention de noms et mode de provisionnement à valider ; (3) DAT-14 (coffre de clés de données) :
non câblé, les objets ne sont pas chiffrés tant qu'aucun coffre n'existe.
T2-14 (c5) : la session du compte de secours (SEC-07) est refusée sur les routes d'écriture des changements et pour l'approbation (pas de second facteur OIDC, ENG-10) — à confirmer par le MOA ; la preuve de pré-production reste saisie par l'appelant (voir docs/securite/changements.md).
T2-15 (ADM-08, ADM-09), valeurs posées sans source, à fixer ou valider par le MOA : période de convergence des suspensions (15 s par
défaut) ; période de collecte de la consommation (300 s par défaut, bornes 5 s à 24 h) ; délai de grâce de fin de fenêtre du trafic (5 s) ;
plafond d'un export (20 000 mesures, 366 jours) ; rattachement d'une mesure à l'intervalle ]début, fin] par la fin de sa période (granularité de
facturation FIN-02, T5-06) ; trafic d'un site hors passerelle, volumes persistants et bases : non mesurés.
T2-08 (g4, publication DAT-12/INV-04), valeurs posées sans source, à valider par le MOA : attente maximale de la publication précédente d'une même clé (20 s, au-dessous du délai de 30 s d'un PUT) ; reprise espacée des publications en échec (3 essais à chaque tour, puis 2^n minutes jusqu'à 6 h) ; une publication `_publication/<id>` de la courante est retenue tant qu'une publication plus ancienne de la même clé reste à achever (surcoût de stockage temporaire, jamais permanent). Limite connue : le garde-fou entre processus (autre réplique) repose sur la vérification après écriture, pas sur une exclusion.
T3-03 (sauvegardes, h1), à fixer ou valider par le MOA : (1) `age` (chiffrement des sauvegardes, E-25 §1) n'est pas figé dans `versions.lock` :
ADR et empreinte à poser ; (2) seuil d'alerte de l'archivage des journaux : E-25 §4 (5 min, appliqué par délégation) l'emporte sur BAK-07
(15 min) — alerte à 5 min, niveau « erreur » à 15 min ; (3) rétention de la sauvegarde de référence : 30 j + 8 hebdomadaires = 86 j (E-25),
30 j pour les quotidiennes ; (4) une copie physique PostgreSQL (pour la restauration à un instant donné) est sauvegardée avec l'application qui la
déclare : le rattachement des copies physiques d'une grappe MUTUALISÉE (une copie par grappe, pas par application) reste à trancher ;
(5) volumes et objets (restic), journaux via Barman Cloud (CNPG) et MariaDB (journaux binaires) : non câblés, le moteur ne couvre que
PostgreSQL (pg_dump, pg_basebackup, journaux) et les dossiers de configuration ; (5 bis) BAK-08 : Grafana n'est pas déployé, donc aucun tableau de bord n'est sauvegardé (la source `sourceSupervision` en accepte le dossier de
provisionnement dès qu'il existera) ; sont couverts `infra/supervision` (règles, Alertmanager, Alloy, Loki, objectifs) et `infra/materiel`
(inventaire) ; (6) tâche de fond `demarrerSauvegardes` et routes HTTP
(sauvegarde.restaurer, sauvegarde.telecharger) non câblées dans principal.ts / serveur.ts (fichiers partagés).
T3-03 câblage (h4), à fixer ou valider par le MOA : (1) variables `SOUVERAIN_SAUVEGARDES_*` (S3, REGION, COMPARTIMENT, CLE, DESTINATAIRE, SOURCES ; IDENTITE et INTERVALLE_S facultatives, 60 s par défaut) : tout ou rien, absentes = service désactivé (routes 503, suppression d'application refusée) ; en production l'absence n'est PAS refusée au démarrage (alerte locale seulement) : faut-il l'exiger ? (2) mode d'accès aux bases à sauvegarder : un préfixe de commande configuré par application (`SOUVERAIN_SAUVEGARDES_SOURCES`, ex. exécution dans le pod PostgreSQL) — composant et mode (exec, connexion réseau) non tranchés ; (3) droits : la suppression selon la rétention et le listage sont gardés par `sauvegarde.restaurer` (aucun droit de suppression ni de lecture distinct dans la table, E-32) ; (4) « approbation distincte » du téléchargement par un opérateur non implémentée : refusée (403 APPROVAL_REQUIRED), seul un super-administrateur ou le propriétaire télécharge ; (5) restauration synchrone (pas de tâche suivie, pas de plafond de durée) ; (6) la migration d'application n'a pas d'exécutant de production : `migrer` refuse en 501 après la sauvegarde préalable ; (7) portées de jeton `sauvegardes:restaurer` et `sauvegardes:telecharger` : migration 0052 (verbes admis par le contrôle de 0002) ; (8) journaux (WAL, BAK-07), volumes et objets (restic), MariaDB : toujours non câblés ; `age` toujours non figé dans versions.lock.
T3-04 (h11, BAK-03, BAK-05, BAK-06), à fixer ou valider par le MOA : (1) composant : `rest-server` (restic, `--append-only`) n'est PAS dans `versions.lock` ni dans une ADR : c'est le moyen retenu ici pour un dépôt restic en ajout seul (essai sur l'image `restic/rest-server` 0.15.0) ; à figer par ADR (ENG-11, ENG-15), ou à remplacer ; (2) Garage : il n'est pas établi qu'une clé « écriture » ne puisse ni supprimer ni écraser (E-25 §3) — non vérifié ; l'immuabilité de ces objets repose sur les instantanés ZFS et le refus d'écrasement du moteur ; (3) restic n'a pas de clé en écriture seule : toute clé restic lit le dépôt (E-25 §2) ; (4) rétention de la purge restic du site : 86 j d'après l'heure d'ARRIVÉE (E-25, T3-03 réserve 3) ; (5) taille de l'échantillon hebdomadaire des exercices (`FRACTION_ECHANTILLON_DEFAUT` = 10 %, au moins un sujet) : valeur posée sans source ; (6) l'exercice de perte d'un site est ENREGISTRÉ (durée, RTO, preuve signée), pas automatisé (machines vierges, TST-22) ; les périodes antérieures au premier exercice ne sont pas exigées ; la liste des sites à exercer (`MoteurExercices.sites`) et le RTO viennent de l'appelant, sans valeur par défaut ; (7) restauration à l'origine de la configuration et des noms : le registre de la plateforme est la source de vérité, la restauration le COMPARE et refuse un écart (RESTORE_REGISTRY_DIVERGENT), elle ne le réécrit pas ; (8) restauration à l'origine des secrets : seule la forme « dossier de fichiers » est livrée (`secretsDossier`) ; Kubernetes Secrets, instantané de volume Longhorn, MariaDB et etcd : non câblés, non vérifiés ; (9) le catalogue des sauvegardes vit dans la base de la plateforme : sa propre reconstruction après perte d'un site (avant de restaurer quoi que ce soit) n'est pas traitée ; (10) câblage non fait (fichiers partagés) : `principal.ts` doit appeler `demarrerExercices(moteurExercices)` avec `verifiables` (sources `combinerVerifiables(sourcePostgresqlVerifiable, SourceRestic, SourceDocuments)`), et `sauvegardes-env.ts` doit construire ces sources ; (11) ZFS réel (instantanés horaires 35 j sous hold, délégation `zfs allow`), site de sauvegarde physique et copie déconnectée hebdomadaire : NON VÉRIFIÉS (scripts `infra/backup/zfs-*.sh`, texte contrôlé seulement).
T3-04 (h13, réserves de v24), à fixer ou valider par le MOA : (1) câblage fait : `sauvegardes-env.ts` construit des sources contrôlables par sujet (`bases`, `dossiers`, `restic` {etiquette, jeux}, `secrets` (dossier), `registre` (noms + configuration)) dans `SOUVERAIN_SAUVEGARDES_SOURCES` — la MÊME source sauvegarde et restaure ; `principal.ts` lance `demarrerExercices` avec le service (variables facultatives `_EXERCICES_INTERVALLE_S` 300 s, `_SITES`, `_ECHANTILLON`) ; les exercices sont actifs dès que le service l'est : sans identité de restauration (`_IDENTITE`) chaque exercice ÉCHOUE et alerte l'astreinte (voulu) ; (2) restauration d'application complète : `application: true` sur la route de restauration existante (droit `sauvegarde.restaurer`, 404 inter-organisations, audit `sauvegarde.restaurer_application`, 200 avec `conforme` et contrôles, 422 si la source n'est pas contrôlable) : à valider ; (3) `POST /api/v1/exercices/perte-de-site` (compte de la plateforme, droit `sauvegarde.restaurer`) enregistre l'exercice de perte de site : RTO et preuve obligatoires, un par site et par semestre (409) ; qui a le droit de l'enregistrer (aujourd'hui super-administrateur et opérateur) : à valider ; (4) minuteries `infra/backup/*.timer` : instantanés ZFS horaires, purge ZFS quotidienne 03:17, purge restic quotidienne 03:41 (86 j) ; comptes `sauv-instantanes` / `sauv-purge`, fichier `/etc/souverain/sauvegarde-site.env` (`SOUVERAIN_ZFS_DATASETS`, `SOUVERAIN_RESTIC_DEPOT`), chemins `/usr/local/lib/souverain/backup/` : horaires et chemins posés sans source, à valider ; installation et exécution par systemd réel, ZFS réel, Garage, site physique : NON VÉRIFIÉS ; `rest-server` toujours hors `versions.lock` (inchangé, ENG-11) ; (5) alerte « aucun exercice n'a jamais tourné » : référence = première sauvegarde réussie, au-delà de 7 jours, une alerte par semaine (seuil d'une période, posé sans source) ; (6) `validee` exposée dans la liste des sauvegardes (BAK-06) ; natures `noms`, `secrets`, `configuration`, `volume`, `objets` ajoutées au contrat de la liste.
T3-01 (h3, CLU-05, CLU-06, EXP-08), valeurs et choix posés sans source, à fixer ou valider par le MOA : quorum d'écriture de Valkey = 1 réplique saine
(déduit de DAT-17, cache reconstructible) contre la majorité pour PostgreSQL, Garage et MariaDB ; seuil « ≤ 50 % de la capacité utile de deux
nœuds » d'E-27 en P1 non codé (la garde de réserve applique « capacité restante après perte du plus grand domaine ≥ 0 », nœud en vidange compté hors
service) ; retrait définitif d'un serveur refusé sous 3 serveurs ; sans état de grappe lisible, vidange et retrait refusés par prudence ;
blocs minimaux dans les fichiers réservés : FAITS par l'agent h9 (`principal.ts` : `SOUVERAIN_MAINTENANCE_KUBECTL` et
`SOUVERAIN_MAINTENANCE_STATEFULSETS` → `GardeMaintenance` ; `serveur.ts` : action `terminer_vidange` ; preuve :
tests/integration/noeuds-cablage.test.ts). Reste au MOA : (a) la route `retirer` déclare gérer `double_approbation` sans
l'appliquer — forme de la seconde approbation d'un retrait de nœud à décider ; (b) RBAC de lecture du compte de service du plan
de contrôle et présence de kubectl dans son image : non vérifiés, à fournir par l'exploitation. Voir docs/exploitation/noeuds.md.
T3-01 : l'essai sous charge sur grappe réelle (`tests/grappe/noeuds.test.ts`, grappe privée `h3-t301`) est NON VÉRIFIÉ : l'hôte ne démarre pas une
seconde grappe (inotify, le troisième serveur n'obtient pas son CRI). Décision à prendre par le MOA : relever `fs.inotify.max_user_instances` sur l'hôte
d'essai, ou autoriser l'essai sur la grappe partagée (ajout d'un nœud, redémarrages un par un, remise en l'état). Tant qu'elle n'est pas prise, cet essai
échoue sur cet hôte ; il n'a pas été ignoré (INTERDITS de tools/trace.py).
T3-03 (h8) : archivage des journaux PostgreSQL (BAK-07) : en production `sauvegardes-env.ts` ne câble PAS `journaux`, `grappes` ni `recuperation` ; l'alerte
de retard d'archivage (5 min, E-25 §4) et la restauration à un instant donné ne s'y évaluent donc jamais. L'ADR-17 et E-25 §1 désignent le plugin Barman Cloud
(CNPG) comme archiveur des WAL, avec chiffrement côté client « à établir au prototype T0-07, à défaut ADR de remplacement » : ce prototype n'est pas fait et le
dépôt de sauvegarde (`DepotObjets`) ne sait ni lister ni dater les objets. Rien n'a été inventé. Décision MOA : (a) retenir Barman Cloud et fournir le prototype T0-07
(chiffrement des WAL), le moteur lira alors le retard depuis l'exporteur (`archivage_journaux_retard_secondes`, règle `ArchivageJournauxEnRetard`) ou depuis le
dépôt ; ou (b) un ADR de remplacement (ENG-15) qui fait archiver les WAL par le moteur (`PorteJournaux`, `PorteRecuperation`). Tant que non tranché : non vérifié en production.
T3-05 (h8) : OBS-05 : la minuterie systemd mensuelle (`infra/supervision/systemd/`) est une première convention (le dépôt n'en avait pas pour les tâches planifiées) :
le MOA confirme systemd (hôte de supervision) ou un CronJob, le chemin d'installation et l'adresse de Prometheus. Exécution par un systemd réel : non vérifié.

T3-01 (h12, relecture de sécurité) : décisions en attente du MOA (ENG-11).
(1) Seconde approbation du retrait d'un nœud (E-32 §4, `contracts/droits.yaml` : `noeud.retirer` = `double_approbation`). Aucun mécanisme
n'existe : la route `POST /nodes/{id}/actions/retirer` ne déclare donc plus la condition gérée et répond 403 `APPROVAL_REQUIRED`
(échec fermé, comme `organisation.supprimer`) ; le retrait n'est plus joignable par l'API. Proposition à valider : table
`approbations_noeud` calquée sur la migration 0046, route `.../actions/retirer/approuver`, approbateur super-administrateur humain
DISTINCT du demandeur, contrainte unique (tâche, approbateur) ; la tâche de retrait ne part qu'après l'approbation. La même décision vaut
pour `organisation.supprimer`.
(2) Quarantaine d'urgence d'un nœud en charge (S2-2) : comportement retenu par défaut, à confirmer — elle reste possible sans garde (machine
volée) mais laisse un audit `noeud.quarantaine_sans_vidange` et une alerte ; le RETRAIT qui suit (depuis QUARANTAINE) applique la garde
de retrait (quorum etcd, répliques, réserve, minimum de 3 serveurs).
(3) Retrait d'un serveur de contrôle (S3-4) : refusé (`ETCD_MEMBER_REMOVAL_REQUIRED`) tant que le membre etcd n'est pas retiré à la main ;
aucun geste ne le fait aujourd'hui et le plan de contrôle ne peut pas constater qu'il l'a été. À décider : procédure d'exploitation signée
ou geste `etcdctl member remove` outillé.
(4) Effacement cryptographique (S3-1) : jamais effectué ni simulé par le plan de contrôle ; un nœud RETIRE porte `effacement:
a_fournir_sur_materiel` (liste des nœuds) et un audit `noeud.effacement_non_effectue`. La preuve d'effacement se fournit sur le matériel.
T3-06 (h10, supervision d'autonomie, OBS-09 à OBS-12), à fixer ou valider par le MOA : (1) noms et plages du modèle de mesures (`infra/supervision/autonomie/modele-mesures.json`)
et exporteurs de production (onduleur, capteurs, contrôleur du groupe, wattmètre indépendant) : aucun composant choisi (ENG-11), onduleur via un outil de type NUT à décider ; (2) tolérances de
recoupement avec l'instrument indépendant (consommation 10 %, température 3 °C, charge de batterie 5 points) : posées sans source ; (3) `LiaisonCoupee` après 1 min, période des
sondes 15 s, aucun seuil de dégradation (le TDR §17.1 n'en donne pas) ; adresses des points de référence des opérateurs et ICMP contre HTTP pour la sonde : à choisir ; débit mesuré par iperf3
(intrusif) : rythme à fixer ; bascule automatique vers la liaison de secours (OBS-10) : non implémentée ici, matériel de routage, non vérifié ; (4) indicateur Énergie : valeur retenue = charge
horaire moyenne maximale de la fenêtre, rendement 0,9 et DoD 0,8 de E-08 ; Humain : « intervention humaine » = écriture au journal d'audit d'une session `oidc:` et pannes multiples non exclues ;
(5) « action automatique » = auteur `systeme:*` ou action `automatique.*` (la liste fermée d'AUT-08 reste à T3-10) ; (6) rôle `souverain_supervision` (lecture de la vue `supervision_actions`,
migration 0056) à créer par le propriétaire de la base avec un mot de passe du coffre ; (7) câblage non fait dans les fichiers réservés : exécution périodique de `ecrireMesuresAudit`
(apps/api/src/outils/exporter-autonomie.ts) dans `principal.ts`, déploiement de Prometheus/Alloy avec `--storage.tsdb.retention.time=1y`. Tout ce qui est capteur, onduleur, batterie,
groupe, liaison réelle : « non vérifié » (voir infra/supervision/autonomie/README.md).

## Procédure d'intégration
EDMOND pousse `edmond/<ticket>` avec rapport en tête du dernier message de commit. Le PRINCIPAL fusionne, rejoue portes
et tests, lance le vérificateur indépendant, met à jour `plan/statut.csv`, pousse sur les trois branches.

T3-05 (h2, supervision) : décisions en attente du MOA — composant de la passerelle SMS (SVC-10, le banc n'utilise qu'un récepteur
d'essai) ; tableaux Grafana par locataire pour les journaux (OBS-04, aucune source Loki commune pour ne pas mélanger les locataires) ;
exporteurs de production (onduleur, capteurs du local, grappe, moteur de remédiation) à choisir. Essai matériel prêt, non exécuté :
`docs/exploitation/essai-hors-bande-materiel.md`.
T3-01 (vérification v25, accepté sous réserve) — décisions MOA à ajouter : (a) la quarantaine d'un nœud en charge reste possible sans garde de quorum (audit `noeud.quarantaine_sans_vidange` et alerte, mais pas de blocage) : confirmer ce compromis d'urgence ; (b) le retrait d'un serveur de contrôle déjà perdu est bloqué tant que le membre etcd n'est pas retiré à la main (`ETCD_MEMBER_REMOVAL_REQUIRED`) : outiller ou procéduraliser ; (c) `attendreStable` rend la main à l'expiration du délai sans erreur : la santé constatée ensuite arrête le déroulé ; (d) tant que la seconde approbation du retrait n'existe pas, CLU-05 n'est pas exécutable de bout en bout par l'API (échec fermé voulu).
T3-10 (h15, remédiation) : migrations 0065-0066 ; moteur `apps/api/src/domaine/remediation.ts`, liste fermée `contracts/src/remediation.ts` (v1), machine `contracts/machines/remediation.json`. Non vérifié : exécutants réels (kubectl, systemd, certificats), aucun essai sur grappe ; câblage dans serveur.ts/principal.ts (GET /remediations, métrique `remediation_disjoncteur_ouvert` via `metriquesDisjoncteur`, tâche périodique) laissé à h13 ; seuils de la règle Prometheus non rejoués sur le banc. Décisions MOA (lectures retenues, à ratifier) : (a) E-05 et AUT-09 combinés : après 3 échecs la ressource est escaladée et sort de la boucle, la pause de 10 min est le délai minimal avant qu'un opérateur puisse la réarmer ; (b) un succès remet le compteur de tentatives à 0 (le rythme anormal est borné par le disjoncteur) ; (c) « domaine en panne » = signalé comme perdu par la supervision (`domaineEnPanne`), les ressources d'un tel domaine ne comptent pas dans le rythme anormal ; (d) la mise à l'échelle (AUT-10) est gelée par le disjoncteur ; (e) bail d'une action 5 min (reprise par un autre acteur au-delà) ; (f) l'empreinte de la liste v1 est figée dans tests/contracts/remediation.test.ts (ajout d'action = ADR + test d'injection). Le test ADM-12 de donnees.test.ts échoue pour `exercices_restauration.periode` (migration 0055, hors T3-10).
T3-07 (h16, délestage INF-10 / AUT-06) : décisions en attente du MOA — valeurs de la configuration (table `delestage_configuration`, aucune valeur par défaut) : seuils 40 % (réduction) et 20 % (arrêt) repris des alertes BatterieSous40/20 du TDR §17.1 à confirmer comme seuils d'INF-10 ; hystérésis de reprise et délai entre deux démarrages (AUT-06, « délai par nœud ») : valeurs à fixer (sans source) ; ordre d'arrêt de production (table `delestage_ordre`, services réels, nœuds) à saisir ; règle retenue : les services prioritaires (Or, plan de contrôle, données, amorçage, E-06) reprennent dès l'arrêt levé, les non prioritaires seulement au-dessus du seuil de réduction + hystérésis. NON VÉRIFIÉ : onduleur et batterie réels (charge simulée par le capteur d'essai), actionneurs de production (grappe) et branchement du moteur dans l'API (`tourDelestage` n'est pas appelé par serveur.ts/principal.ts).

h17 (câblage T3-10, T3-07, T3-06 dans principal.ts / serveur.ts) : GET /remediations et /remediations/metrics gardées par `noeud.lire` (super-administrateur, opérateur, auditeur ; aucun accès locataire). Non vérifié : exécutants réels de remédiation et de délestage (aucun livré : aucune action, panne alertée une fois), scrape Prometheus authentifié de /remediations/metrics, jetons Keycloak réels (tests avec clé ES256 d'essai), onduleur. Décisions MOA : (a) droit de lecture `noeud.lire` ou nouveau droit dédié ; authentification du scrape Prometheus de la métrique ; (b) périodes par défaut 60 s (suivi remédiation, délestage, export autonomie), hors seuils ; (c) `SOUVERAIN_REMEDIATION_EXECUTANTS` refusée tant qu'aucun exécutant n'est livré ; choix du couple panne → action de la boucle de remédiation non fait (aucune source) ; (d) migration 0072 : fonction SECURITY DEFINER (comptes par catégorie) plutôt qu'un droit sur la vue supervision_actions (test OBS-12 maintenu) ; (e) tests/integration/remediation.test.ts (AUT-12, ~l.559) doit attendre l'entrée supplémentaire `automatique.relancer_tache` (auteur systeme:remediation) : modification bloquée par le contrôle automatique, à faire par le coordinateur.

T3-11 (h20, reconstruction et mises à jour hors ligne : infra/reconstruction/) : décisions MOA — (a) « chaque trimestre » (BAK-10) lu comme 92 jours ; (b) mise à jour : un lot plus ancien est refusé, le même lot réimporté est sans effet, un seul niveau de retour arrière ; (c) la sauvegarde doit porter un `SHA256SUMS` à la racine du chemin sauvegardé (à produire par le moteur de sauvegarde, non fait) ; (d) contenu réel du lot (image système Ubuntu 26.04, images par empreinte de versions.lock, miroirs de paquets OBS-07, outils d'installation) et format de support : non figés, le banc n'utilise que des fichiers d'essai et le restic 0.20.0 de l'image restic ; (e) clé de signature du lot, deux lieux de conservation, parts de Shamir (CNT-02) : à fournir par le MOA, aucune clé réelle dans le dépôt ; (f) outils d'amorçage hors lot (cosign, python3) à figer dans versions.lock. NON VÉRIFIÉ : machines vierges physiques, PXE, installation système, jonction k3s, temps ≤ 24 h sur matériel (ENG-07).
T3-12 (h21, horloge et 72 h sans humain, AUT-15, AUT-17) : migration 0073 (`horloge_reperes`, plancher par nœud, croissant seulement) ; garde `apps/api/src/domaine/horloge-fiable.ts` (repli sur l'horloge monotone, intervalle [tot, tard], échec fermé `HORLOGE_INCERTAINE`) ; tour `horloge-fond.ts` (audit `systeme:horloge` / `automatique.*`, alerte, plancher) ; harnais `apps/api/src/outils/compte-rendu-autonomie.ts` ; essai `infra/essais-longs/tst-38/`. Décisions MOA (valeurs sans source, posées pour ne pas bloquer) : (1) délai de silence au-delà duquel la source de temps est tenue pour perdue : 5 min (`DELAI_SOURCE_MS`) ; (2) marge de renouvellement des certificats de courte durée avant la fin de fiabilité de l'horloge : 24 h (`MARGE_RENOUVELLEMENT_MS`) ; (3) tolérance entre t0 et l'entrée `automatique.source_perdue` du compte rendu : 10 min (`TOLERANCE_COUPURE_MS`) ; (4) au-delà de 72 h SANS source, l'horloge devient INCERTAINE (échec fermé, alerte critique, escalade) : borne E-29 pt 2 (≤ 1 s par 72 h) lue strictement ; (5) la source de temps n'est confrontée qu'à l'horloge monotone du nœud : la comparaison aux NTP des deux socles (E-29 pt 3) reste à l'exploitation. NON VÉRIFIÉ : les 72 h réelles (TST-38) ; chrony, récepteur GNSS, oscillateur (aucun exécutant : `lireSource` est à fournir) ; le renouvellement effectif des certificats (step-ca, PKI-10) ; l'installation de `GardeHorloge` dans `principal.ts` : à câbler (non fait, fichier réservé) : `new GardeHorloge({ murale: () => new Date(), monotone: () => performance.now(), plancher: await chargerPlancher(pool, noeud) })`, `Deps.horloge = horlogePrudente(garde)` pour la remédiation et le délestage, `surveillerEcheances(pool, garde.evaluer().tard, …)`, et une tâche périodique `tourHorloge(pool, garde, noeud, lireSource, emettre)` ; les jetons et sessions (sessions.ts, oidc.ts) gardent leur horloge actuelle : `exigerHorlogeFiable` est à y appeler au câblage. Le compte rendu d'autonomie ne dit « atteint » que sur une fenêtre ≥ 72 h : le test accéléré ne vérifie que le calcul.
