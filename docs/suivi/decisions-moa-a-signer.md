# Décisions du MOA en attente (synthèse)

État au 2026-12-28. Aucune de ces décisions n'a été prise par les agents : elles sont posées ici pour être tranchées en une seule fois.
Le détail de chacune est dans `docs/suivi/coordination.md` (entrée du ticket) et dans le rapport du vérificateur.
Les colonnes « Décision » et « Approuvé par » restent vides : elles sont à remplir par le MOA seul.

Ordre de lecture : d'abord ce qui bloque un « fait » logiciel, ensuite les valeurs sans source, ensuite les composants.

## A. Bloque le passage en « fait » d'une exigence logicielle
| # | Sujet | Exigence(s) | Choix proposé | Décision | Approuvé par |
|---|---|---|---|---|---|
| A1 | Seconde approbation du retrait d'un nœud et de la suppression d'une organisation (E-32 §4, non ratifié) | CLU-05, ADM-01 | Table `approbations_noeud` calquée sur la migration 0046, route `.../actions/retirer/approuver`, super-administrateur humain distinct, contrainte unique (tâche, approbateur). En attendant : refus fermé (403). | | |
| A2 | Composant d'archivage des journaux d'écriture PostgreSQL | BAK-07, BAK-02 (instant donné) | (a) Barman Cloud avec le prototype T0-07, ou (b) ADR de remplacement (ENG-15). Tant que non tranché, l'alerte de retard d'archivage ne s'évalue pas en production. | | |
| A3 | Plafond de débit absent du manifeste | PRF-04 | Compter le défaut de 10 Mbit/s, ou rendre le plafond obligatoire. | | |
| A4 | Plafond `parametres_derogation.duree_max_secondes` | PKI-07, SEC-10 | À poser ; sans lui toute approbation de dérogation est refusée (échec fermé voulu). | | |
| A5 | Source des certificats de site (alerte à 10 jours) | PKI-05 | Désigner la source (ENG-11). | | |
| A6 | Étiquette de zone obligatoire à l'inscription d'un nœud | CLU-09 | Poser l'étiquette lors de l'inscription, ou assouplir la contrainte de zone. Longhorn `replica-zone-soft-anti-affinity` à ratifier. | | |
| A7 | Configuration des sauvegardes obligatoire en production | BAK-01 | Refuser le démarrage sans `SOUVERAIN_SAUVEGARDES_*` en profil prod ? | | |

## B. Composants à figer (`versions.lock` ou ADR)
| # | Composant | Remarque |
|---|---|---|
| B1 | `age` (chiffrement des sauvegardes, E-25 §1) | Empreinte et ADR à poser. |
| B2 | `rest-server` (dépôt restic en ajout seul) | Ni dans `versions.lock` ni dans un ADR : figer ou remplacer. |
| B3 | `cosign` v3.1.7 | Empreinte sha256 proposée : `51c91de4d1a42872db0067b48518175e8cb08f6c1d53c21bdc8cb1c552f53afe`. |
| B4 | Planification des tâches périodiques | systemd (retenu par défaut, chemin `/usr/local/lib/souverain/supervision/`) ou CronJob. |
| B5 | Passerelle SMS (SVC-10) | Composant non choisi ; le banc n'utilise qu'un récepteur d'essai. |
| B6 | Module `caddy-ratelimit`, stockage de certificats partagé, EAB, passerelles actives/passives, PKI-03 DNS-01 (TDR) contre http-01 (E-18) | Décisions déjà ouvertes avant ce lot. |

## C. Valeurs posées sans source (à valider ou corriger)
| # | Valeur | Où |
|---|---|---|
| C1 | Attente maximale de publication d'une clé : 20 s, puis 503 ; reprise : 3 essais puis 2^n minutes jusqu'à 6 h | DAT-12 |
| C2 | Rétention des sauvegardes : 30 j quotidiennes, 86 j références | BAK-01 |
| C3 | Seuil de retard d'archivage : 5 min (E-25 §4) ou 15 min (BAK-07) ; niveau « erreur » à 15 min | BAK-07 |
| C4 | Échantillon hebdomadaire de restauration : 10 % | BAK-06 |
| C5 | Rétention de purge restic : 86 j d'après l'heure d'arrivée | BAK-05 |
| C6 | Quorum d'écriture Valkey = 1 ; seuil « ≤ 50 % de la capacité de deux nœuds » d'E-27 non codé | CLU-05 |
| C7 | Racine à 180 jours (E-18 §4) | PKI-05 |
| C8 | Périodes de convergence (15 s), de collecte (300 s), plafond d'export (20 000 mesures) | ADM-08, ADM-09 |

## D. Comportements à confirmer
| # | Sujet |
|---|---|
| D1 | Quarantaine d'urgence d'un nœud en charge : possible sans garde de quorum, avec audit et alerte ; garde au retrait suivant. |
| D2 | Retrait d'un serveur de contrôle déjà perdu : bloqué tant que le membre etcd n'est pas retiré à la main. |
| D3 | Session du compte de secours refusée sur l'écriture et l'approbation des changements (SEC-07). |
| D4 | Refus de tout `xn--` en sous-domaine aligné (restreint les IDN légitimes). |
| D5 | Téléchargement de sauvegarde par un opérateur : « approbation distincte » non implémentée (refus 403). |
| D6 | Le courriel n'est pas un canal hors bande tant que D7 est différé (E-24). |
| D7 | MariaDB « lecture seule » qui garde DELETE/DROP (écart avec E-30). |
| D8 | Non-câblage de DAT-14 (coffre de clés de données) : objets non chiffrés tant qu'aucun coffre n'existe. |
| D9 | Provisionnement des compartiments Garage `c-<application>` / `q-<application>` et de leurs clés. |
| D10 | Caractère obligatoire des médias en profil production ; plafonds des médias. |
| D11 | Cache partagé : instance dédiée ou `noeviction` ; 256 Mo / `allkeys-lru`. |
| D12 | Délais de la charte JUR-01 (signature du MOA requise). |

## F. Décisions ajoutées par les lots T3-02, T3-06, T3-07, T3-09, T3-10, T3-11, T3-12 (colonnes « Décision » et « Approuvé par » vides)
| # | Sujet | Décision | Approuvé par |
|---|---|---|---|
| F1 | CLU-12 : RTO de la classe Or ≤ 30 s. Mesuré 40–48 s pour la base. Soit une ADR (seuil), soit une détection de nœud plus serrée (faux positifs). L'essai reste ROUGE tant que non tranché. | | |
| F2 | Valeurs de tolérance par classe posées par l'admission (E-34). | | |
| F3 | Opérateur CloudNativePG en 1 réplique : point unique pour la bascule (deux répliques ou anti-affinité). | | |
| F4 | OBS-10 : bascule automatique vers la liaison de secours, ni implémentée ni testée. | | |
| F5 | E-05 : le cordon est refusé pendant les 60 min de démarrage à froid alors que E-05 dit qu'il n'est jamais gelé. | | |
| F6 | T3-09 : double approbation du lancement de la reconstruction ; période de sauvegarde de `plateforme:controle` ; période d'ancrage de l'audit ; signature du manifeste ; RPO etcd 6 h. | | |
| F7 | T3-09 : activation par défaut de la garde de reconstruction en production (aujourd'hui opt-in : `SOUVERAIN_QUORUM_GARDE`). | | |
| F8 | T3-11 : contenu et format du lot de reconstruction ; clé de signature ; parts de Shamir. | | |
| F9 | T3-12 : silence de source de temps 5 min ; marge de renouvellement des certificats 24 h ; tolérance 10 min ; période du tour d'horloge 60 s ; `exp` des JWT jugé sur l'horloge du système. | | |
| F10 | T3-07 : seuils 40/20, hystérésis, délai de démarrage étalé, ordre d'arrêt de production (valeurs sans source). | | |
| F11 | Droit de lecture de `/remediations` ; authentification du scrape Prometheus. | | |
| F12 | `fs.inotify.max_user_instances` de l'hôte d'essai : relever, ou autoriser l'essai de T3-01 sur la grappe partagée (bloque aussi `tests/grappe/quorum.test.ts`). | | |
| F13 | Vérification T3-02 (v31) : CLU-12 REFUSÉ (RTO Or ≤ 30 s : base 41–51 s, instances Or jusqu'à 54 s au tour 1 ; l'essai reste rouge). CLU-21 REFUSÉ (partiel) : aucune règle `alertes.yml` ni test pour « au-delà de la capacité de réserve, alerte OBS-01 ». INV-04 sous réserve : l'essai de grappe ne détecte pas le retrait de la réplication synchrone (mutation `synchronous_commit: local` non détectée). Reste à faire côté code, sans décision du MOA : règle d'alerte de capacité de réserve + test, test de la réplication synchrone. | | |
| F14 | Vérification T3-12 (v34) : AUT-15 sous réserve (mutation `.tard` → `.tot` dans `maintenantSur` non détectée, effet ≤ 1 s) ; AUT-17 non vérifié (72 h réelles, escalade au-delà de 72 h non prouvée, relevé de dérive signé E-29 absent). Défaut du compte rendu (humain à t0) corrigé. | | |
| F15 | Vérification T3-11 (v33) : AUT-14 fait. AUT-13, BAK-10, ENG-13, OBS-08 sous réserve : installation système et jonction k3s non livrées, planification trimestrielle et pipeline de version non câblés, miroirs OBS-07 non exercés. | | |
| F16 | Vérification T3-08 (v35) : AUT-04, AUT-05, AUT-07, CLU-20 sous réserve : TPM/Tang/LUKS2 réels non vérifiés, essais E-06 manquants (arrêt long, sans Internet, caches vidés), orchestrateur non appelé dans l'API (lieu d'exécution à décider), 6 étapes sur 21 projetées sur k3d. | | |

## G. Décisions ajoutées par le dépôt de code et de base (h44, 2026-12-29) — « décision de l'utilisateur du 2026-12-29, à signer »
| # | Sujet | Décision | Approuvé par |
|---|---|---|---|
| G1 | Principe : « on charge le code, ça prend le code et c'est appliqué ; pour la base de données, on change la base, ça prend ; les deux sont liés systématiquement ». Dossier complet, zip, tar, tar.gz ou fichiers simples ; aucune limite fonctionnelle de taille (5 et 10 Gio et plus). Décision de l'utilisateur du 2026-12-29, à signer. | | |
| G2 | Limites par défaut très élevées (20 Gio par archive et par fichier, 200 Gio décompressés, 1 000 000 de fichiers, rapport de décompression 100 avec plafond 1 000), toutes réglables ; garde-fou réel : quota de disque de l'organisation. Valeurs sans source. | | |
| G3 | Constructeur d'images : BuildKit sans privilèges (ADR-55, « Proposée », ENG-11 levé par l'utilisateur le 2026-12-29). Ratification de l'ADR-55 par le MOA. | | |
| G4 | Dérogation PSS : l'espace `construction-sources` est en profil `privileged` (BuildKit sans privilèges exige seccomp et AppArmor non confinés, capacités SETUID et SETGID, utilisateur 1000, `--oci-worker-no-process-sandbox`), compensée par gVisor, réseau fermé, aucun secret ni jeton Kubernetes. À accepter ou à remplacer. | | |
| G5 | Empreinte de l'image BuildKit (`v0.23.2-rootless`, `sha256:cab9367…a85a9`) relevée via `mirror.gcr.io` ; non revérifiée sur Docker Hub (saturé). À revérifier avant la mise en service. | | |
| G6 | Images des outils d'import de base (PostgreSQL, MariaDB) : version à figer par le MOA (`SOUVERAIN_IMPORT_BASE_IMAGE_*`) ; sans elles, l'import répond 501. | | |
| G7 | INV-04 : une migration incompatible avec la version précédente n'est acceptée qu'avec `retourBase: restauration` ; le retour arrière restaure la sauvegarde d'avant la migration, donc les écritures faites entre-temps sont PERDUES. À accepter explicitement, ou à refuser (migrations expand/contract seulement). | | |
| G8 | Rétention d'un dépôt non lié : 168 h ; fenêtres antivirus de 1 Gio avec recouvrement de 1 Mio ; parts de 64 Mio ; URL présignées de 15 min au plus. Valeurs sans source. | | |
| G9 | Clé de publication des images (`SOUVERAIN_CLE_PUBLICATION`) : sans elle l'image construite reste `A_PUBLIER` (l'opérateur signe avec la clé du MOA, ENG-10). | | |
| G10 | Vérification de la somme de chaque part à l'envoi (`x-amz-content-sha256`) non faite : une corruption n'est détectée qu'à la vérification de l'archive. À accepter. | | |

## E. Ce qui ne se ferme pas par du logiciel (matériel ou durée réelle)
Essai sous charge sur grappe réelle (T3-01, nécessite une seconde grappe : limite `fs.inotify.max_user_instances` de l'hôte d'essai), ZFS réel et site de sauvegarde physique, modems GSM, onduleurs et capteurs, groupe électrogène, effacement cryptographique réel, 72 h et 30 jours d'essai, liaison d'opérateur réelle, Garage réel sur trois machines, MariaDB Galera sur trois machines.
Ces points restent « non vérifié » ; leurs dispositions logicielles (règles, guides, essais prêts) sont livrées.
