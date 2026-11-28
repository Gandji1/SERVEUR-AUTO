# SouverainNet — Termes de référence V2.1

**Centrale de données propriétaire et réseau parallèle souverain**

Version 2.1 · 28 novembre 2026 · Maître d'ouvrage : Edmond · Projet — décisions du MOA intégrées

## Sommaire

- [0. Contrôle du document](#0-contrôle-du-document)
  - [0.0 Historique des versions](#00-historique-des-versions)
  - [0.1 Sources et priorité](#01-sources-et-priorité)
  - [0.2 Conventions normatives](#02-conventions-normatives)
  - [0.3 Glossaire](#03-glossaire)
- [1. Contexte, vision et objet](#1-contexte-vision-et-objet)
  - [1.1 Vision](#11-vision)
  - [1.2 Problème à résoudre](#12-problème-à-résoudre)
  - [1.3 Objet du marché](#13-objet-du-marché)
- [2. Périmètre, contraintes et dépendances](#2-périmètre-contraintes-et-dépendances)
  - [2.1 Capacités incluses dans la V2.1](#21-capacités-incluses-dans-la-v21)
  - [2.2 Applications à pouvoir héberger](#22-applications-à-pouvoir-héberger)
  - [2.3 Hors périmètre](#23-hors-périmètre)
  - [2.4 Hypothèses à vérifier au lot 0](#24-hypothèses-à-vérifier-au-lot-0)
  - [2.5 Registre des dépendances externes résiduelles](#25-registre-des-dépendances-externes-résiduelles)
- [3. Objectifs mesurables](#3-objectifs-mesurables)
  - [3.1 Performance et usage](#31-performance-et-usage)
  - [3.2 Objectifs d'autonomie](#32-objectifs-dautonomie)
- [4. Acteurs et droits](#4-acteurs-et-droits)
- [5. Principes et infrastructure physique](#5-principes-et-infrastructure-physique)
  - [5.1 Invariants](#51-invariants)
  - [5.2 Profils de déploiement](#52-profils-de-déploiement)
  - [5.3 Profils matériels indicatifs](#53-profils-matériels-indicatifs)
  - [5.4 Réseau et accès physique](#54-réseau-et-accès-physique)
  - [5.5 Énergie](#55-énergie)
  - [5.6 Socle matériel complémentaire](#56-socle-matériel-complémentaire)
- [6. Architecture générale](#6-architecture-générale)
  - [6.1 Les quatre plans](#61-les-quatre-plans)
  - [6.2 Topologie régionale et mondiale](#62-topologie-régionale-et-mondiale)
  - [6.3 Décisions d'architecture et versions](#63-décisions-darchitecture-et-versions)
  - [6.4 Une seule couche de réplication par donnée](#64-une-seule-couche-de-réplication-par-donnée)
  - [6.5 Partage des sites et parcours d'une requête](#65-partage-des-sites-et-parcours-dune-requête)
- [7. Grappe, nœuds et capacité](#7-grappe-nœuds-et-capacité)
  - [7.1 Rôles des nœuds](#71-rôles-des-nœuds)
  - [7.2 Inscription d'un nœud](#72-inscription-dun-nœud)
  - [7.3 Placement et tolérance aux pannes](#73-placement-et-tolérance-aux-pannes)
  - [7.4 Modèle de capacité](#74-modèle-de-capacité)
- [8. Plan de données](#8-plan-de-données)
  - [8.1 Stratégie des bases](#81-stratégie-des-bases)
  - [8.2 Stockage objet et médias](#82-stockage-objet-et-médias)
  - [8.3 Volumes et cache](#83-volumes-et-cache)
  - [8.4 Dimensionnement du stockage](#84-dimensionnement-du-stockage)
  - [8.5 Classes de service](#85-classes-de-service)
- [9. Noms souverains et DNS](#9-noms-souverains-et-dns)
  - [9.1 Extensions](#91-extensions)
  - [9.2 Règles de validation](#92-règles-de-validation)
  - [9.3 Cycle de vie d'un nom](#93-cycle-de-vie-dun-nom)
  - [9.4 Sous-domaines et enregistrements](#94-sous-domaines-et-enregistrements)
  - [9.5 Service de résolution](#95-service-de-résolution)
- [10. Plateforme d'hébergement](#10-plateforme-dhébergement)
  - [10.1 Création d'une application](#101-création-dune-application)
  - [10.2 Cycle de vie](#102-cycle-de-vie)
  - [10.3 Formats de déploiement](#103-formats-de-déploiement)
  - [10.4 Services offerts aux applications](#104-services-offerts-aux-applications)
  - [10.5 Modèles de déploiement](#105-modèles-de-déploiement)
  - [10.6 Isolement et limites](#106-isolement-et-limites)
  - [10.7 Services transverses de l'écosystème](#107-services-transverses-de-lécosystème)
- [11. Panneau d'administration et portail](#11-panneau-dadministration-et-portail)
  - [11.1 Authentification](#111-authentification)
  - [11.2 Écrans](#112-écrans)
- [12. Modèle de données du plan de contrôle](#12-modèle-de-données-du-plan-de-contrôle)
- [13. Interfaces de programmation](#13-interfaces-de-programmation)
- [14. Client d'accès et activation](#14-client-daccès-et-activation)
  - [14.1 Principe et contrainte d'amorçage](#141-principe-et-contrainte-damorçage)
  - [14.2 Comportement obligatoire](#142-comportement-obligatoire)
  - [14.3 Réalisation par plateforme](#143-réalisation-par-plateforme)
  - [14.4 Composant de bureau](#144-composant-de-bureau)
  - [14.5 Passerelle sans installation : chemin par défaut](#145-passerelle-sans-installation--chemin-par-défaut)
  - [14.6 Navigation hors connexion par site](#146-navigation-hors-connexion-par-site)
  - [14.7 Échelle d'activation et installation prudente](#147-échelle-dactivation-et-installation-prudente)
  - [14.8 Îlot local](#148-îlot-local)
- [15. Certificats et sécurité](#15-certificats-et-sécurité)
  - [15.1 Infrastructure de clés](#151-infrastructure-de-clés)
  - [15.2 Passerelles](#152-passerelles)
  - [15.3 Modèle de menaces](#153-modèle-de-menaces)
  - [15.4 Contrôles transverses](#154-contrôles-transverses)
- [16. Sauvegarde et reprise](#16-sauvegarde-et-reprise)
  - [16.1 Règle de protection](#161-règle-de-protection)
  - [16.2 Exigences](#162-exigences)
  - [16.3 Objectifs de reprise](#163-objectifs-de-reprise)
  - [16.4 Capacité de sauvegarde](#164-capacité-de-sauvegarde)
- [17. Surveillance et exploitation](#17-surveillance-et-exploitation)
  - [17.1 Éléments surveillés](#171-éléments-surveillés)
- [18. Services de l'écosystème](#18-services-de-lécosystème)
  - [18.1 Découverte et identité](#181-découverte-et-identité)
  - [18.2 Communication](#182-communication)
  - [18.3 Sorties vers l'extérieur et garanties de service](#183-sorties-vers-lextérieur-et-garanties-de-service)
- [19. Autonomie opérationnelle](#19-autonomie-opérationnelle)
  - [19.1 Socle de site](#191-socle-de-site)
  - [19.2 Démarrage à froid](#192-démarrage-à-froid)
  - [19.3 Réparation et mise à l'échelle automatiques](#193-réparation-et-mise-à-léchelle-automatiques)
  - [19.4 Reconstruction, mises à jour et amorçage sans Internet](#194-reconstruction-mises-à-jour-et-amorçage-sans-internet)
- [20. Exploitation, économie et continuité](#20-exploitation-économie-et-continuité)
  - [20.1 Continuité organisationnelle](#201-continuité-organisationnelle)
  - [20.2 Support, abus et incidents](#202-support-abus-et-incidents)
  - [20.3 Économie et facturation](#203-économie-et-facturation)
  - [20.4 Changements, environnements et capacité](#204-changements-environnements-et-capacité)
- [21. Gouvernance, droit et protection des personnes](#21-gouvernance-droit-et-protection-des-personnes)
- [22. Performance et capacité](#22-performance-et-capacité)
  - [22.1 Paliers de validation](#221-paliers-de-validation)
  - [22.2 Objectifs mesurés en charge](#222-objectifs-mesurés-en-charge)
  - [22.3 Bande passante](#223-bande-passante)
- [23. Ingénierie pour une réalisation par Claude Code](#23-ingénierie-pour-une-réalisation-par-claude-code)
  - [23.1 Organisation du dépôt](#231-organisation-du-dépôt)
  - [23.2 Règles de développement](#232-règles-de-développement)
  - [23.3 Responsabilités](#233-responsabilités)
- [24. Plan de réalisation](#24-plan-de-réalisation)
- [25. Risques et décisions](#25-risques-et-décisions)
  - [25.1 Registre des risques](#251-registre-des-risques)
  - [25.2 Interdictions permanentes](#252-interdictions-permanentes)
  - [25.3 Décisions attendues du MOA au lot 0](#253-décisions-attendues-du-moa-au-lot-0)
- [26. Recette et livrables](#26-recette-et-livrables)
  - [26.1 Tests d'acceptation](#261-tests-dacceptation)
  - [26.2 Conditions de réception](#262-conditions-de-réception)
  - [26.3 Livrables](#263-livrables)
- [Annexe A — Manifeste d'application souverain.yaml](#annexe-a--manifeste-dapplication-souverainyaml)
- [Annexe B — Extraits de configuration de référence](#annexe-b--extraits-de-configuration-de-référence)
  - [B.1 Serveur k3s](#b1-serveur-k3s)
  - [B.2 Grappe PostgreSQL mutualisée](#b2-grappe-postgresql-mutualisée)
  - [B.3 Garage](#b3-garage)
  - [B.4 Résolution sélective sous Windows](#b4-résolution-sélective-sous-windows)
- [Annexe C — Modèle de CLAUDE.md](#annexe-c--modèle-de-claudemd)
- [Annexe D — Message d'ouverture d'un lot](#annexe-d--message-douverture-dun-lot)
- [Annexe E — Exemple d'échange d'API](#annexe-e--exemple-déchange-dapi)
- [Annexe F — Traçabilité avec la V1](#annexe-f--traçabilité-avec-la-v1)
- [Annexe G — Références consultées le 28 novembre 2026](#annexe-g--références-consultées-le-28-novembre-2026)
- [Annexe H — Nomenclature d'achat indicative (INF-16)](#annexe-h--nomenclature-dachat-indicative-inf-16)
- [Annexe I — Traçabilité des compléments validés par le MOA](#annexe-i--traçabilité-des-compléments-validés-par-le-moa)

## 0. Contrôle du document

| Élément | Valeur |
|---|---|
| Titre | SouverainNet — Termes de référence de développement |
| Version | 2.1 (amende la V2.0 du 28 novembre 2026) |
| Date | 28 novembre 2026 |
| Maître d'ouvrage (MOA) | Edmond |
| Réalisation | Claude Code, supervisé par le MOA et, le cas échéant, une équipe technique |
| Statut | Projet ; décisions du MOA du 28 novembre 2026 intégrées ; les points restés ouverts figurent au §25.3 |

### 0.0 Historique des versions

| Version | Contenu |
|---|---|
| V1 | Serveur unique, plan de 4 jours (archivée) |
| V2.0 | Centrale multi-machines propriétaire, réseau parallèle, 30 tests d'acceptation |
| V2.1 | Autonomie opérationnelle (§19), services de l'écosystème (§18), exploitation, économie et continuité (§20), activation prudente du client par échelle de niveaux (§14.7), navigation hors connexion par site et îlot local (§14.6, §14.8), extensions alignées (§9.1), socle matériel et climatisation (§5.6), 19 tests supplémentaires (TST-31 à TST-49). Les compléments validés sont tracés à l'annexe I |

### 0.1 Sources et priorité

Le présent document intègre le TDR V1, la note projet SouverainNet et les décisions du MOA : (a) combiner plusieurs machines qui se partagent les sites et leurs données ; (b) toutes les machines de la centrale de données appartiennent exclusivement au MOA ; (c) le client d'accès par Internet conserve la logique « un clic, une acceptation » ; (d) les compléments issus de l'audit d'autonomie de la V2.0, tous validés ; (e) une activation prudente du client à partir d'un seul « Oui », sans installation à l'insu de l'utilisateur ; (f) des extensions proches de celles de l'ICANN pour le repérage ; (g) la navigation sans Internet, activable site par site au déploiement. En cas de contradiction, la présente version prévaut. L'annexe F trace la correspondance avec la V1 et l'annexe I les compléments validés.

### 0.2 Conventions normatives

- **DOIT** : exigence obligatoire, vérifiée par un test. **DEVRAIT** : exigence attendue, toute dérogation étant motivée par écrit. **PEUT** : option.
- Chaque exigence porte un identifiant unique (par exemple `DNS-04`). Elle est énoncée **une seule fois** ; les autres sections la citent par son identifiant.
- Préfixes : `INV` invariant, `ADR` décision d'architecture, `INF` infrastructure, `CLU` grappe, `DAT` données, `DNS` nommage, `PKI` certificats, `APP` hébergement, `ADM` administration, `API` interfaces, `CLI` client, `SEC` sécurité, `BAK` sauvegarde, `OBS` exploitation, `PRF` performance, `JUR` gouvernance, `ENG` ingénierie, `TST` test d'acceptation, `RSK` risque, `SVC` service transverse de l'écosystème, `FIN` soutenabilité financière, `CNT` continuité organisationnelle, `AUT` autonomie opérationnelle, `EXP` exploitation et changements.
- Unités : Go et To désignent les capacités ; les calculs sont indicatifs et appliquent les hypothèses écrites à côté d'eux.

### 0.3 Glossaire

| Terme | Définition |
|---|---|
| Centrale de données | Ensemble des machines du MOA qui hébergent, stockent, routent et protègent l'écosystème |
| Région | Ensemble autonome de machines reliées par un réseau local à faible latence, sur un même site ou des sites très proches |
| Région mère | Région qui porte le plan de contrôle global (registre, panneau) |
| Nœud | Machine physique inscrite dans la centrale |
| Grappe | Ensemble des nœuds d'une région orchestrés par k3s |
| Passerelle | Nœud doté d'une adresse IP publique, point d'entrée HTTPS et DNS |
| Agent de nœud | Composant serveur d'inscription et d'inventaire (`souverain-node`) |
| Client | Composant installé chez le visiteur après son accord (`souverain-agent` ou application mobile) |
| Écosystème | Noms et services servis sous les extensions SouverainNet |
| Locataire | Client hébergé, propriétaire d'applications et de domaines |
| RPO / RTO | Perte de données maximale admise / durée maximale de reprise |
| Quorum | Majorité nécessaire à une décision : ⌊n/2⌋ + 1 membres sur n |
| Socle de site | Deux petites machines hors grappe (rôle `bas`) qui fournissent à un site le temps, les noms, le déverrouillage et les miroirs (`AUT-01`) |
| Démarrage à froid | Redémarrage de toute la centrale après une coupure électrique totale (§19.2) |
| Échelle d'activation | Suite de niveaux d'accès du visiteur, du moins au plus intrusif (§14.7) |
| Extensions alignées | Extensions proches de celles de l'ICANN (`.come`, `.nete`, `.orga`) pour faciliter le repérage (`DNS-17`) |
| Îlot local | Machine de proximité du MOA qui réplique en lecture seule des sites choisis (§14.8) |
| Lot de reconstruction | Ensemble signé permettant de reconstruire une région sans Internet (`AUT-13`) |

## 1. Contexte, vision et objet

### 1.1 Vision

SouverainNet est un **réseau parallèle souverain** : une centrale de données appartenant au MOA, extensible machine par machine et région par région, qui héberge des sites, applications, bases de données et noms de domaine sous des extensions propres. Il se superpose à l'Internet existant et l'utilise comme moyen de transport, sans le remplacer ni le perturber.

> Un utilisateur clique une fois, accepte une fois, puis accède librement à l'écosystème sans perturber les autres réseaux ni alourdir son appareil.

La mention « accepte une fois » désigne le consentement donné à SouverainNet. Les systèmes d'exploitation imposent leurs propres confirmations, précisées au §14.

### 1.2 Problème à résoudre

Une machine unique ne peut pas porter un parc important : 1 000 sites plafonnés à 1 Go de mémoire représentent jusqu'à 1 000 Go, auxquels s'ajoutent les répliques et les réserves de panne. La plateforme DOIT donc agréger des machines, y répartir les charges, répliquer les données et survivre à la perte d'une machine sans intervention.

Agréger ne signifie pas fusionner les mémoires : chaque instance d'application s'exécute entièrement sur un nœud. La capacité globale résulte du placement de nombreuses instances ; une application ne dépasse la taille d'un nœud que si elle est conçue pour s'exécuter en plusieurs instances.

### 1.3 Objet du marché

Concevoir, développer, tester et documenter :

1. la plateforme d'administration et le portail des locataires ;
2. le moteur de déploiement d'applications sur une grappe de machines ;
3. le système de noms souverains et ses services DNS ;
4. les services de données répliqués (bases, fichiers, volumes) ;
5. l'infrastructure de certificats et les passerelles HTTPS ;
6. les sauvegardes, la restauration, la surveillance et l'exploitation ;
7. l'agent de nœud et la procédure d'extension de la centrale ;
8. le client léger multiplateforme, son échelle d'activation et la page d'activation ;
9. les services de l'écosystème (annuaire, identité, messagerie, appels, notifications) ;
10. l'autonomie opérationnelle : démarrage à froid, réparation, reconstruction sans Internet ;
11. l'exploitation : support, abus, facturation, changements, continuité humaine.

## 2. Périmètre, contraintes et dépendances

### 2.1 Capacités incluses dans la V2.1

- Gestion des clients, des espaces d'hébergement, des quotas et des accès.
- Création, déploiement, exploitation et suppression d'applications modernes.
- Enregistrement et cycle de vie des noms sous `.bni`, `.afriq`, `.zeta`, `.souverain`.
- Bases de données, stockage de fichiers et médias, sauvegardes, restauration.
- Centrale multi-machines, puis multi-régions, avec reprise sur panne.
- Accès en réseau local et par Internet, avec ou sans connexion mondiale pour le réseau local.
- Fonctionnement sur alimentation solaire secourue.
- Accès sans aucune installation par défaut (passerelle), avec client complémentaire optionnel.
- Navigation hors connexion par site, lorsque le locataire l'active.
- Services de l'écosystème : annuaire et recherche, identité, messagerie et courriel internes, appels, notifications, SMS (§18).
- Autonomie opérationnelle : démarrage à froid, réparation automatique, reconstruction et mise à jour sans Internet (§19).
- Exploitation : support, signalements d'abus, tarification et facturation, changements, continuité humaine (§20).
- Extensions alignées sur celles de l'ICANN pour le repérage, avec garde-fous contre l'hameçonnage (`DNS-17` à `DNS-19`).

### 2.2 Applications à pouvoir héberger

La plateforme fournit l'infrastructure, des modèles de déploiement et des API prêtes à recevoir ces applications ; elle **ne développe pas** les applications métier elles-mêmes. Les fonctions citées (recherche, commentaires, paiement, etc.) relèvent du code de chaque application, appuyé sur les services de la plateforme.

| Type | Exemple | Besoins couverts par la plateforme | Services (§10.4) | Classe conseillée |
|---|---|---|---|---|
| Réseau social | Fil et messagerie | Comptes, publications, commentaires, messages, notifications, médias | BD, objets, cache, file, temps réel | Argent ou Or |
| Vidéo courte | Clips verticaux | Envoi, transcodage, lecture, mentions « j'aime », commentaires, abonnements | BD, objets, file, transcodage | Argent |
| Streaming | Catalogue vidéo | Envoi, catalogue, lecture, recherche, commentaires, statistiques | BD, objets, file, transcodage | Argent |
| Université numérique | E-learning | Cours, vidéos, quiz, devoirs, certificats, élèves, enseignants | BD, objets, file | Argent |
| Hôpital numérique | Dossier patient | Rendez-vous, dossiers, prescriptions, facturation, rôles, confidentialité | BD dédiée, objets chiffrés | Or |
| Boutique en ligne | E-commerce | Produits, panier, commandes, paiement, stocks, clients | BD, objets, cache | Argent |
| Gestion scolaire | École | Élèves, classes, notes, présences, emplois du temps | BD, objets | Bronze ou Argent |
| Gestion hospitalière | Établissement | Services, lits, facturation, dossiers | BD dédiée, objets chiffrés | Or |
| Facturation, entreprise et métier | ERP léger, CRM, RH | Utilisateurs, rôles, clients, factures, stocks, employés, rapports | BD, objets, file | Bronze ou Argent |
| Portail communautaire ou public | Services administratifs | Pages, formulaires, comptes, suivi | BD, objets | Argent |
| Sites simples | Vitrine, portfolio, boutique simple, présentation d'entreprise | Pages, images, formulaires, contact | Service statique mutualisé ou BD | Statique ou Bronze |

### 2.3 Hors périmètre

- Vente publique de domaines `.com`, `.org`, `.bj` ; accréditation ICANN ; création d'une extension publique mondiale.
- Développement complet des applications du §2.2.
- Encaissement en ligne par un prestataire de paiement : seul un connecteur optionnel est prévu (`FIN-04`) ; la mesure, la tarification et la facturation sont incluses (§20.3).
- Messagerie ouverte à l'Internet public (envoi et réception vers l'extérieur), tant que la décision D7 n'est pas levée ; le courriel interne est inclus (`SVC-07`).
- Installation du client à l'insu de l'utilisateur sur un appareil qui ne lui appartient pas ou que l'organisation ne gère pas (`CLI-19`).
- Intégration mobile native complète, au-delà du client d'accès.
- Participation de machines appartenant à des tiers (exclue par `INV-01`).
- Écriture simultanée d'une même base dans plusieurs régions (actif-actif).
- Entraînement ou service de modèles d'intelligence artificielle.

### 2.4 Hypothèses à vérifier au lot 0

| N° | Hypothèse | Conséquence si elle est fausse |
|---|---|---|
| H1 | Chaque région dispose d'au moins une, idéalement deux, liaisons Internet avec adresses IP publiques fixes, sans NAT d'opérateur (CGNAT) | Pas d'accès par Internet depuis cette région sans changer d'offre ou de fournisseur |
| H2 | Un second site physique est disponible pour les sauvegardes | La perte du site entraîne la perte des données |
| H3 | La bande passante montante couvre le besoin du §22.3 | Réduction des usages vidéo ou ajout de capacité |
| H4 | L'énergie secourue couvre les durées du §5.5 | Arrêts ordonnés et disponibilité réduite |
| H5 | Les extensions choisies, alignées comprises, ne sont ni déléguées ni candidates à l'ICANN | Renommage avant toute diffusion (`DNS-02`) |
| H6 | Le budget couvre la nomenclature de l'annexe H, énergie et climatisation comprises | Profil P1 seul, périmètre matériel réduit |
| H7 | Au moins deux administrateurs peuvent être formés (`CNT-01`) | Dépendance à une seule personne (`RSK-06`) |
| H8 | Les transports chiffrés vers nos résolveurs ne sont interdits dans aucun pays visé | Repli sur l'accès par passerelle et les îlots locaux (`JUR-11`) |

### 2.5 Registre des dépendances externes résiduelles

Posséder ses machines ne supprime pas toute dépendance. Les suivantes sont **admises, inventoriées et dotées d'un repli** ; toute nouvelle dépendance exige une décision écrite du MOA.

| Dépendance | Usage | Repli |
|---|---|---|
| Fournisseurs d'accès Internet | Transport entre visiteurs et passerelles | Deux opérateurs ; service local maintenu (`INV-08`) |
| Réseau électrique | Alimentation | Solaire, batteries, onduleurs (§5.5) |
| Nom public d'amorçage et son bureau d'enregistrement | Page d'activation atteignable avant installation (`CLI-02`) | QR code, fichier signé, portail du réseau local |
| Autorité de certification publique | HTTPS de la seule page d'amorçage | Second émetteur configuré |
| Certificats de signature et magasins d'applications | Installation du client sans alerte | Distribution directe signée avec empreinte publiée |
| Programme de vérification des développeurs Android | Installation de l'application sans attente supplémentaire (`CLI-27`) | Accès par passerelle (`CLI-18`) ; distribution hors ligne |
| Second domaine d'amorçage et son bureau d'enregistrement | Résilience de l'activation (`AUT-16`) | Domaines d'extensions et de registres différents |
| Opérateur mobile (modem SMS possédé) | Alertes hors bande | Courriel et alerte sonore locale |
| Logiciels libres amont | Socle technique | Versions figées, miroirs internes, veille de sécurité |

## 3. Objectifs mesurables

### 3.1 Performance et usage

| Objectif | Indicateur | Cible V2.1 |
|---|---|---|
| Extensibilité | Ajout d'un nœud sans interruption | ≤ 30 min, 0 coupure |
| Résilience | Perte d'un nœud quelconque | Aucune écriture confirmée perdue ; reprise selon la classe (§8.5) |
| Charge de référence | Applications actives simultanées | ≥ 20 (socle V1), architecture éprouvée en charge à 200 puis dimensionnable à 1 000 |
| Usage | Utilisateurs simultanés par application légère | ≥ 100 |
| Comptes | Utilisateurs enregistrés par application | ≥ 1 000 |
| Médias | Volume total initial | ≥ 50 Go (socle), capacité extensible en To |
| Sauvegarde | Applications sauvegardées quotidiennement | 100 % |
| Non-perturbation | Requêtes hors écosystème traitées par le client | 0 |
| Simplicité | Création d'une application par le formulaire | ≤ 5 min jusqu'au site accessible |
| Activation | Gestes demandés au visiteur pour ouvrir un site | Un clic sur le lien ; un « Oui » seulement pour installer un composant |

### 3.2 Objectifs d'autonomie

| Axe | Indicateur | Cible | Preuve |
|---|---|---|---|
| Réseau | Service du réseau local sans Internet | ≥ 30 jours | TST-44, TST-13 |
| Énergie | Fonctionnement sans réseau électrique ni soleil, climatisation comprise | ≥ 24 h, cible 48 h | TST-23 |
| Humain | Fonctionnement sans intervention humaine, hors pannes multiples | ≥ 72 h | TST-38 |
| Reprise | Redémarrage complet après coupure totale | 95 % des applications en ≤ 30 min, toutes en ≤ 60 min | TST-32 |
| Reconstruction | Région reconstruite sur machines vierges, sans Internet | ≤ 24 h, livraison du matériel exclue | TST-33 |
| Relève | Administrateurs formés aux procédures critiques | ≥ 2 | TST-48 |
| Économie | Modèle de coûts publié, comparé chaque mois aux factures, seuil de rentabilité calculé | Oui | TST-47 |

Ces cibles valent pour la centrale et son réseau local. L'accès par Internet dépend toujours de liaisons tierces (§2.5).

## 4. Acteurs et droits

| Rôle | Mission |
|---|---|
| Super-administrateur (MOA) | Tous droits ; garde des clés maîtresses ; approbation des nœuds |
| Opérateur | Exploitation quotidienne, déploiements, incidents |
| Support | Assistance aux locataires, lecture et actions limitées |
| Auditeur | Lecture seule, journaux et conformité |
| Propriétaire locataire | Gère les applications, domaines, membres et sauvegardes de son organisation |
| Développeur locataire | Déploie et consulte les journaux des applications autorisées |
| Visiteur | Utilise les sites ; aucun compte plateforme requis |

| Action | SA | Op | Sup | Aud | Prop | Dév |
|---|---|---|---|---|---|---|
| Gérer nœuds et régions | Oui | Maintenance | Non | Lire | Non | Non |
| Créer ou suspendre un locataire | Oui | Oui | Non | Lire | Non | Non |
| Supprimer un locataire | Oui | Non | Non | Non | Non | Non |
| Créer une application | Oui | Oui | Non | Lire | Oui, dans les quotas | Selon délégation |
| Démarrer, arrêter, redémarrer | Oui | Oui | Redémarrer | Non | Oui | Oui |
| Gérer domaines et DNS | Oui | Oui | Lire | Lire | Les siens | Lire |
| Restaurer une sauvegarde | Oui | Oui | Non | Non | La sienne | Non |
| Télécharger une sauvegarde | Oui | Sur approbation | Non | Non | La sienne | Non |
| Lire le journal d'audit | Oui | Partiel | Non | Oui | Le sien | Non |
| Gérer plans tarifaires, factures et paiements | Oui | Non | Non | Lire | Les siens, en lecture | Non |
| Traiter un signalement d'abus | Oui | Oui | Oui | Lire | Non | Non |
| Approuver une sortie vers un domaine extérieur (`SVC-11`) | Oui | Oui | Non | Lire | Demander | Non |

`ADM-01` — Les droits DOIVENT être refusés par défaut, évalués côté serveur à chaque requête et cloisonnés par locataire.

## 5. Principes et infrastructure physique

### 5.1 Invariants

Les invariants priment sur toute autre exigence.

| ID | Invariant |
|---|---|
| INV-01 | **Propriété** : toute machine qui exécute, stocke, route ou sauvegarde des données de l'écosystème appartient au MOA et reste sous son contrôle physique. Aucun cloud, serveur loué, réseau de diffusion ou relais tiers, ni service en ligne dans la chaîne d'exécution. |
| INV-02 | **Non-perturbation** : le client ne modifie jamais la résolution ni le routage des noms hors écosystème. |
| INV-03 | **Consentement et réversibilité** : aucune modification d'un appareil sans action explicite de son utilisateur ou de l'organisation qui le gère ; aucune installation silencieuse ni dissimulée à un visiteur ; désactivation et suppression complètes. |
| INV-04 | **Durabilité** : la perte d'une seule machine ne fait perdre aucune écriture confirmée sur les données persistantes. |
| INV-05 | **Source de vérité unique** : l'état désiré réside dans la base du plan de contrôle (infrastructure d'amorçage : dépôt Git interne). Tout le reste en est dérivé et réconcilié. |
| INV-06 | **Non-redondance technique** : une seule technologie par fonction et une seule couche de réplication par donnée. |
| INV-07 | **Idempotence** : rejouer une opération ne crée ni doublon ni dégât. |
| INV-08 | **Autonomie régionale** : coupée du reste du monde, une région continue de servir ses sites à son réseau local. |
| INV-09 | **Accès de repli** : l'écosystème reste accessible par une méthode sans installation de logiciel (passerelle HTTPS proxifiante), sur toute plateforme, que l'installation d'un client natif aboutisse ou non. |

### 5.2 Profils de déploiement

| Profil | Composition | Usage et limites |
|---|---|---|
| P0 Laboratoire | 6 à 7 machines virtuelles sur un hôte d'au moins 64 Go de RAM | Développement et tests ; aucune donnée réelle |
| P1 Production minimale | 3 nœuds polyvalents (contrôle, calcul, stockage, passerelle) + 1 machine de sauvegarde sur un autre site + 2 machines de socle | Tolère la perte d'un nœud ; le stockage objet reste dégradé jusqu'à réparation |
| P2 Région standard | 3 contrôle, N calcul, ≥ 4 stockage, 2 passerelles, 2 socle, 1 sauvegarde distante | Production courante, extension horizontale |
| P3 Multi-régions | Plusieurs P1 ou P2, une région mère | Proximité, reprise après perte d'un site |
| P4 Îlot local | 1 à 3 machines de proximité qui répliquent en lecture seule des sites choisis (§14.8) | Navigation sans Internet sur un site distant ; jamais source de vérité |

`INF-01` — La mise en production exige au minimum le profil P1. Un serveur unique n'est admis que pour le laboratoire ; un îlot P4 n'est qu'une réplique et ne déroge pas à cette règle.

### 5.3 Profils matériels indicatifs

| Rôle | Processeur | Mémoire ECC | Stockage | Réseau |
|---|---|---|---|---|
| Contrôle | 8 cœurs | 32 Go | 2 × 960 Go NVMe avec protection contre les coupures | 2 × 10 GbE |
| Calcul | 32 cœurs | 128 Go | 2 × 1,92 To NVMe | 2 × 10 GbE |
| Stockage | 12 cœurs | 64 Go | NVMe pour métadonnées + disques selon §8.4 | 2 × 10 GbE |
| Passerelle | 8 cœurs | 16 à 32 Go | 2 × 480 Go SSD | 2 × 10 GbE + accès opérateurs |
| Sauvegarde | 8 cœurs | 64 Go | ZFS, capacité selon §16.4 | 10 GbE |
| Polyvalent (P1) | 24 à 32 cœurs | 128 Go | NVMe système et données, disques médias | 2 × 10 GbE |
| Socle de site (×2) | 4 à 8 cœurs | 16 à 32 Go | 2 × 480 Go SSD | 2 × 2,5 GbE |

- `INF-02` — Les machines DOIVENT disposer de mémoire ECC, de disques à protection d'alimentation pour les bases et d'une interface de gestion à distance isolée.
- `INF-03` — L'inventaire DOIT enregistrer numéro de série, propriétaire, emplacement physique, disques, garantie et date de mise en service.
- `INF-04` — Une pièce de rechange critique (disque, alimentation, interface réseau) DEVRAIT être disponible sur chaque site.

### 5.4 Réseau et accès physique

Quatre réseaux logiques : **public** (passerelles), **grappe** (nœuds), **stockage** (réplication), **gestion** (administration et interfaces matérielles).

| Flux entrant public | Port | Destination |
|---|---|---|
| HTTPS (sites) | TCP et UDP 443 | Passerelles |
| Redirection HTTP | TCP 80 | Passerelles |
| DNS chiffré du client | TCP 443 (adresse dédiée ou relais selon le nom) et 853 | Service de résolution |
| DNS de la zone publique d'amorçage | UDP et TCP 53 | Serveurs faisant autorité, sans récursion |
| Appels (STUN/TURN) | UDP et TCP 3478, TCP 5349, plage UDP de relais | Passerelles (`SVC-08`) |
| Liaisons entre régions et sauvegarde | UDP WireGuard | Points de terminaison désignés |
| Administration distante | UDP WireGuard | Bastion appartenant au MOA |

- `INF-05` — Tout autre flux entrant public est refusé ; les zones souveraines ne sont servies sur le port 53 qu'au réseau local et dans les tunnels chiffrés. SSH, bases, API Kubernetes, stockage et interfaces d'exploitation ne sont jamais exposés au public.
- `INF-06` — Le trafic entre nœuds DOIT être chiffré ; l'administration à distance passe par WireGuard puis par SSH avec clés matérielles.
- `INF-07` — Chaque site DOIT avoir un contrôle d'accès physique, un registre des entrées, une détection incendie et des supports chiffrés contre le vol.
- `INF-08` — Chaque site DOIT posséder une source de temps locale (récepteur GNSS ou serveur NTP interne secouru), les certificats et les codes à usage unique exigeant une heure exacte.

### 5.5 Énergie

Autonomie minimale : **24 heures** ; cible : **48 heures** (panneaux solaires, régulateur, batteries, onduleur, parafoudre). Avec P la puissance moyenne, t la durée, DoD la profondeur de décharge admise et η le rendement :

```text
Capacité batterie = P × t / (DoD × η)
Hypothèse V2.1 (climatisation incluse) :
  4 machines × 250 W + réseau 150 W + climatisation ≈ 900 W = 2,05 kW ; DoD 0,8 ; η 0,9
  24 h : 49,2 kWh consommés  → ≈ 68 kWh de batteries nominales
  48 h : 98,4 kWh consommés  → ≈ 137 kWh de batteries nominales
Champ solaire pour la seule consommation journalière,
  avec 4,5 h d'ensoleillement équivalent et un ratio de performance 0,75 : ≈ 14,6 kWc
```

La climatisation domine désormais le bilan : elle DEVRAIT être choisie pour sa frugalité (inverter, consigne large) avant d'être dimensionnée. La recharge après une période sans soleil demande une marge supplémentaire ; les valeurs réelles seront mesurées puis dimensionnées par un électricien qualifié.

- `INF-09` — Les onduleurs DOIVENT signaler leur état à la supervision.
- `INF-10` — Sous un seuil configurable, la plateforme DOIT réduire les charges non prioritaires (transcodage), puis arrêter proprement les services dans l'ordre inverse de leurs dépendances et les redémarrer automatiquement.

### 5.6 Socle matériel complémentaire

La V2.0 détaillait les machines porteuses de charge ; le socle qui les entoure DOIT exister avant toute mise en production.

| ID | Exigence |
|---|---|
| INF-11 | Au moins deux routeurs ou pare-feu de bordure et deux commutateurs par réseau logique (§5.4), en redondance active-passive ou active-active. |
| INF-12 | Un DNS et un DHCP internes (hors zones souveraines) résolvent les machines et distribuent les adresses de gestion ; le plan d'adressage est documenté. |
| INF-13 | Climatisation ou ventilation dimensionnée pour la charge thermique, avec alerte et arrêt gracieux en cas de défaillance ; mise à la terre et parafoudre sur chaque arrivée électrique ; extinction incendie adaptée ; protection contre poussière et humidité. |
| INF-14 | Un groupe électrogène de secours DEVRAIT compléter l'alimentation solaire à partir du profil P2. |
| INF-15 | L'usure (cycles d'écriture des disques, erreurs mémoire corrigées, régime et température des ventilateurs, état des alimentations) est surveillée ; remplacement préventif avant défaillance. |
| INF-16 | Une nomenclature d'achat et un budget indicatif (machines, réseau, pièces de rechange, outillage, bastion, support de clés) accompagnent chaque profil de déploiement (annexe H) ; aucun achat n'est lancé sans devis locaux validés au lot 0. |
| INF-17 | Un plan d'adressage documenté DOIT exister : une plage privée par réseau logique (§5.4), des adresses locales uniques en IPv6 interne, des adresses fixes pour les serveurs ; l'attribution dynamique est réservée au réseau local des usagers et aux postes d'administration (`INF-12`). |
| INF-18 | Chaque local technique DOIT être équipé de capteurs de température, d'humidité, d'eau, de fumée et d'ouverture de porte, reliés à la supervision (`OBS-09`) ; la climatisation est redondante (N+1) et sa défaillance déclenche l'arrêt gracieux d'`INF-13`. |

## 6. Architecture générale

### 6.1 Les quatre plans

```text
                    VISITEURS (client SouverainNet ou réseau local)
                          │ DNS chiffré              │ HTTPS
┌─────────────────────────▼──────────────────────────▼───────────────────┐
│ PLAN D'ACCÈS      Résolution (dnsdist + PowerDNS) │ Passerelles Caddy  │
├─────────────────────────────────────────────────────────────────────────┤
│ PLAN D'EXÉCUTION  Grappe k3s : applications cloisonnées par locataire   │
├─────────────────────────────────────────────────────────────────────────┤
│ PLAN DE DONNÉES   PostgreSQL │ MariaDB │ Garage (objets) │ Longhorn     │
├─────────────────────────────────────────────────────────────────────────┤
│ PLAN DE CONTRÔLE  Panneau et portail │ API │ Registre │ Réconciliateurs │
└─────────────────────────────────────────────────────────────────────────┘
 Transverse : certificats (step-ca) │ secrets │ supervision │ journaux
 Hors grappe : site de sauvegarde (restic, WAL, instantanés ZFS)
```

### 6.2 Topologie régionale et mondiale

```text
          RÉGION MÈRE                               RÉGION N
 ┌───────────────────────────┐            ┌───────────────────────────┐
 │ Plan de contrôle global   │  liaisons  │ Cache du registre         │
 │ DNS primaire (masqué)     │  chiffrées │ DNS secondaire            │
 │ Grappe k3s : 3 serveurs   │◄──────────►│ Grappe k3s : 3 serveurs   │
 │ Calcul + stockage + 2 GW  │ asynchrones│ Calcul + stockage + 2 GW  │
 └─────────────┬─────────────┘            └─────────────┬─────────────┘
               └──────────► SITE(S) DE SAUVEGARDE ◄──────┘
```

- `CLU-01` — Une grappe NE DOIT PAS être étirée sur un réseau étendu : le consensus d'etcd est sensible à la latence. Chaque région est une grappe autonome.
- `CLU-02` — La région mère porte l'unique instance en écriture du registre. Les autres régions en conservent une copie asynchrone qui leur permet de servir (`INV-08`). La promotion d'une autre région est **manuelle** et précédée de l'isolement de l'ancienne, afin d'exclure deux autorités simultanées.
- `CLU-03` — En isolement, une région sert les applications et noms connus ; les créations de noms sont refusées tant que le registre n'est pas joignable.
- `CLU-18` — Le plan de contrôle s'exécute en au moins deux instances et dispose de sa propre grappe PostgreSQL dédiée.

### 6.3 Décisions d'architecture et versions

Les versions ci-dessous sont les lignes de référence au 28 novembre 2026. Le lot 0 DOIT figer les correctifs exacts dans `versions.lock`, après contrôle de la matrice de compatibilité.

| ADR | Fonction | Choix | Motif | Écarté |
|---|---|---|---|---|
| ADR-01 | Système des nœuds | Ubuntu Server 26.04 LTS | Support long, socle de la V1 | Distributions non LTS |
| ADR-02 | Orchestration | k3s 1.36 (containerd) | Léger ; compatible avec la version retenue de CloudNativePG | Docker Compose en production, Docker Swarm |
| ADR-03 | Passerelle HTTPS | Caddy 2 | Acquis V1, ACME natif, configuration par API | Traefik fourni par k3s (désactivé) |
| ADR-04 | Base principale | PostgreSQL 18 + CloudNativePG 1.30 | Réplication synchrone, reprise à un instant donné ; PostgreSQL 19, paru le 19 novembre 2026, attend sa maturation | PostgreSQL 19 en V2.0 |
| ADR-05 | Compatibilité MySQL | MariaDB LTS + mariadb-operator | Applications PHP, WordPress ; remplace le couple MariaDB et MySQL | Serveur MySQL distinct |
| ADR-06 | Petites applications | SQLite sur volume répliqué | Simplicité ; une seule instance | SQLite en haute disponibilité |
| ADR-07 | Stockage objet | Garage (réplication 3) | S3, conçu pour l'auto-hébergement distribué | MinIO communautaire, dépôt archivé |
| ADR-08 | Volumes persistants | Longhorn 1.12 | Réplication bloc intégrée à Kubernetes | Ceph (surdimensionné) |
| ADR-09 | Cache et temps réel | Valkey | Compatible protocole Redis, licence BSD ; données reconstructibles | Redis et Valkey en parallèle |
| ADR-10 | DNS faisant autorité | PowerDNS Authoritative 5.1 (≥ 5.1.4) + dnsdist | API, base SQL, bascule par enregistrements dynamiques, DNS chiffré | Résolveur récursif ouvert |
| ADR-11 | Autorité de certification | step-ca (ACME) | PKI privée automatisée | Autorité interne de chaque Caddy |
| ADR-12 | Dorsale applicative | Node.js 26 LTS, NestJS, TypeScript | Un langage avec l'interface ; contrat d'API typé | Laravel 11, en fin de support sécurité depuis le 12 mars 2026 |
| ADR-13 | File des tâches plateforme | pg-boss (sur PostgreSQL) | Tâches durables et transactionnelles sans autre courtier | File en mémoire |
| ADR-14 | Interface | React, TypeScript, Vite | Acquis V1, adaptatif | Vue en parallèle |
| ADR-15 | Agent de nœud et client de bureau | Go | Binaire statique léger multiplateforme | Cadres de bureau lourds |
| ADR-16 | Application Android | Kotlin | Accès natif aux interfaces requises | Cadre hybride |
| ADR-17 | Sauvegardes | restic (fichiers) ; Barman Cloud Plugin (PostgreSQL) ; outil de l'opérateur (MariaDB) ; ZFS (immuabilité) | Un outil par nature de donnée | Double sauvegarde des mêmes données |
| ADR-18 | Observabilité | Prometheus, Alertmanager, Grafana, Loki, Alloy | Métriques, alertes, journaux unifiés | Solutions en ligne |
| ADR-19 | Dépôt et registre d'images | Forgejo et Zot | Chaîne de construction entièrement possédée | Forges et registres hébergés par des tiers |
| ADR-20 | Sites sans code serveur | Service statique mutualisé (Garage web + Caddy) | Évite un conteneur par site vitrine ; **déroge à la V1** pour ce seul cas | Un conteneur par site statique |
| ADR-21 | Client d'accès par défaut | Passerelle HTTPS proxifiante (sans installation) + application web progressive (PWA) installable | Fonctionne malgré un blocage de l'installation native (vérification Android, Gatekeeper, SmartScreen) ; aucune dépendance à un magasin | Client natif comme unique voie d'accès |
| ADR-22 | Notifications mobiles | Web Push, appuyé sur le service de l'éditeur du navigateur (dépendance résiduelle documentée, §2.5) | Seule méthode multiplateforme sans infrastructure propriétaire disproportionnée | Service de notification maison ; sondage périodique seul |
| ADR-23 | Développeur Android vérifié | Enregistrement du MOA au programme de vérification des développeurs Android | Limite, sans l'annuler, la friction du chargement latéral non vérifié lors du déploiement mondial de 2027 | Rester non vérifié |
| ADR-24 | Résolution native sur Android (option) | Application navigateur intégrée, proxy local interne, aucune modification du système | Évite l'icône VPN (`CLI-09`) et l'installation d'autorité hors de l'application ; complète, sans la remplacer, la passerelle sans installation | VPN local systémique, DNS privé global |
| ADR-25 | Déverrouillage au démarrage | TPM 2.0 + serveur Tang (Clevis), seuil 2 sur n ; repli par partage de Shamir | Redémarrage sans saisie, nœud volé inutilisable | Mot de passe saisi ; clé en clair sur le disque |
| ADR-26 | Recherche interne | Recherche en texte intégral de PostgreSQL | Une seule technologie de données (`INV-06`) | Moteur de recherche distinct |
| ADR-27 | Identité des visiteurs | Fournisseur OpenID Connect auto-hébergé (candidat : Keycloak, version à figer au lot 0) | Norme ouverte, connexion unique | Comptes propres à chaque application |
| ADR-28 | Messagerie et courriel internes | Serveur Matrix auto-hébergé ; serveur de courriel libre (candidat : Stalwart) sans relais externe | Fédération désactivée, données chez le MOA | Services de messagerie mondiaux |
| ADR-29 | Relais d'appels | coturn (STUN et TURN) | Standard WebRTC, déjà éprouvé | Service d'appels tiers |
| ADR-30 | Notifications sans éditeur | ntfy avec UnifiedPush | Auto-hébergé, sans service de l'éditeur du système | Web Push seul |
| ADR-31 | Pare-feu applicatif | Coraza (module de Caddy) avec règles OWASP CRS | Une seule couche de passerelle | Pare-feu distinct devant Caddy |
| ADR-32 | Admission et signatures | Kyverno + cosign | Refus des images non signées, politiques déclaratives | Contrôle manuel |
| ADR-33 | Détection à l'exécution | Falco | Alerte sur comportement anormal des conteneurs | Aucune détection |
| ADR-34 | Antivirus des envois | ClamAV | Libre, mis à jour depuis le miroir interne | Service d'analyse en ligne |
| ADR-35 | Proxy de sortie | Proxy HTTP à liste d'autorisation (candidat : Squid) | Sorties contrôlées et journalisées (`SVC-11`) | Sorties libres |
| ADR-36 | Routeurs et pare-feu de bordure | OPNsense en paire à basculement | Libre, redondance native | Équipement propriétaire non maîtrisé |

`ENG-01` — Remplacer, ajouter ou changer de version majeure d'un composant exige un nouvel ADR versionné dans le dépôt, approuvé par le MOA.

### 6.4 Une seule couche de réplication par donnée

Empiler des réplications multiplie les coûts sans gain proportionnel : une base à trois instances placée sur des volumes eux-mêmes triplés occuperait neuf copies.

| Donnée | Couche qui réplique | Support sous-jacent |
|---|---|---|
| PostgreSQL | PostgreSQL (3 instances) | Disque NVMe local, non répliqué |
| MariaDB | Galera (3 membres) | Disque NVMe local, non répliqué |
| Objets et médias | Garage (3 copies) | Disques locaux |
| Volumes applicatifs et SQLite | Longhorn (3 répliques) | Disques locaux |
| État de la grappe | etcd (3 serveurs) | NVMe local |
| Cache Valkey | Aucune durabilité requise | Mémoire |

### 6.5 Partage des sites et parcours d'une requête

```text
1. L'appareil demande boutique.bni      → résolveur SouverainNet
2. Réponse : adresses des passerelles saines de la région du site
3. HTTPS vers une passerelle Caddy      → certificat du site, route issue du registre
4. Caddy choisit une instance prête     → sur n'importe quel nœud de calcul
5. L'instance lit et écrit              → base (primaire), objets (Garage), volume, cache
6. Chaque couche de données réplique    → sur d'autres machines (tableau du §6.4)
```

Le visiteur ignore quelle machine répond. Ajouter des nœuds augmente la capacité sans changer les noms ; perdre un nœud déplace ses instances vers les autres, dans la limite de la capacité de réserve.

- `CLU-19` — Chaque application et ses données ont **une seule région principale en écriture**. Son nom pointe vers les passerelles de cette région ; d'autres régions ne reçoivent que des copies asynchrones ou, pour les contenus en lecture seule, des instances de service.

## 7. Grappe, nœuds et capacité

### 7.1 Rôles des nœuds

| Étiquette | Rôle | Règle de placement |
|---|---|---|
| `ctl` | Serveur k3s et etcd | 3 par région (5 si nécessaire), nombre impair |
| `wrk` | Applications | Extensible sans limite de principe |
| `sto` | Garage et répliques Longhorn | ≥ 4 en P2, zones physiques distinctes |
| `db` | Instances de bases | ≥ 3, anti-affinité stricte |
| `gw` | Caddy, dnsdist, PowerDNS | ≥ 2, adresses publiques distinctes |
| `bkp` | Sauvegarde | **Hors grappe**, autre site, aucun droit d'accès depuis la grappe vers son administration |
| `bas` | Socle de site | **Hors grappe**, 2 par site, alimentations distinctes (`AUT-01`) |

Avec n serveurs etcd, le quorum vaut ⌊n/2⌋ + 1 : trois serveurs tolèrent une panne, cinq en tolèrent deux. Un nombre pair n'apporte pas de tolérance supplémentaire.

### 7.2 Inscription d'un nœud

L'agent `souverain-node` ne réimplémente pas l'orchestration : il vérifie, inscrit et inventorie la machine, puis installe et configure l'agent k3s.

```text
[Opérateur]  crée un jeton d'inscription (usage unique, durée 1 h, rôle et région fixés)
[Machine]    installe l'OS depuis l'image interne signée, lance souverain-node enroll
[Agent]      génère sa clé localement, envoie inventaire et empreinte (TPM si présent)
[SA]         compare l'empreinte affichée sur la machine et approuve
[Contrôle]   délivre l'identité mTLS et la configuration
[Agent]      contrôle disques, réseau, horloge ; rejoint la grappe en état « cordonné »
[Contrôle]   exécute les tests d'admission, puis active le nœud
```

États : `en_attente → inscrit → admis → actif ⇄ cordonné → vidange → maintenance → retiré`, avec l'état `quarantaine` accessible depuis tous.

| ID | Exigence |
|---|---|
| CLU-04 | Une machine non approuvée par le super-administrateur ne reçoit ni charge ni secret (`INV-01`). |
| CLU-05 | Le retrait suit : cordon, vidange, reconstruction vérifiée des répliques, révocation, effacement cryptographique. La vidange est refusée si elle viole un quorum ou la capacité de réserve. |
| CLU-06 | Les mises à jour des nœuds sont progressives, un domaine de panne à la fois, avec retour arrière et arrêt automatique en cas de dégradation. |
| CLU-07 | L'agent émet un signal de vie toutes les 10 s ; l'inventaire est actualisé chaque heure. |
| CLU-08 | Un nœud perdu ou volé est mis en quarantaine, ses identités révoquées et les secrets exposés renouvelés. |

### 7.3 Placement et tolérance aux pannes

- `CLU-09` — Les instances d'une même application, d'une même base et les répliques d'une même donnée DOIVENT occuper des nœuds distincts, et des zones physiques distinctes lorsqu'elles existent.
- `CLU-10` — Chaque application déclare des réservations et des limites de processeur et de mémoire ; un quota s'applique par espace de noms.
- `CLU-11` — Priorités, de la plus haute à la plus basse : plan de contrôle et données ; classe Or ; Argent ; Bronze ; tâches différables.
- `CLU-12` — La détection de panne et l'éviction DOIVENT être réglées pour tenir les RTO : tolérance « nœud injoignable » abaissée à 60 s au maximum (le défaut courant de 300 s est insuffisant), politique Longhorn de libération des volumes d'un nœud tombé, et contrôles de santé des passerelles écartant sans délai les instances muettes. Le RTO de 30 s de la classe Or, qui dépend aussi de la détection du nœud et de la bascule de la base, est à démontrer au lot 3 ; à défaut il est révisé par ADR.
- `CLU-13` — L'API Kubernetes est jointe par une adresse virtuelle ou un équilibreur interne redondant.

La configuration de référence de k3s figure en annexe B.

### 7.4 Modèle de capacité

Pour des applications i, avec kᵢ instances réservant chacune mᵢ Go (mᵢ = α · Lᵢ, où L est le plafond et α la part réservée) :

```text
M_utile  = M_physique − M_système − M_marge          (ex. 128 − 12 − 16 = 100 Go)
N_mem    = ⌈ Σ kᵢ·mᵢ / M_utile ⌉
N_cpu    = ⌈ Σ kᵢ·cᵢ / (C_utile × s) ⌉              (s : surallocation processeur admise)
N_pods   = ⌈ nombre total de pods / P_utile ⌉
N_calcul = max(N_mem, N_cpu, N_pods) + f             (f : pannes tolérées, 2 conseillé)
```

Cas de référence : 1 000 applications Bronze (une instance, un pod), plafond 1 Go, 128 Go par nœud, f = 2, processeur supposé non limitant.

| α (réservé / plafond) | N_mem | Pods utiles 100 (défaut 110) → N | Pods utiles 190 (réglage 200) → N |
|---|---|---|---|
| 1,00 | 10 | 12 | 12 |
| 0,50 | 5 | 12 (limite par les pods) | 8 |
| 0,25 | 3 | 12 (limite par les pods) | 8 |

Conséquences :

- `CLU-14` — La limite de pods par nœud DOIT être configurée à 200 avec une plage d'adresses de pods suffisante (masque /23 par nœud ; une plage de grappe /16 limite alors à 128 nœuds, à élargir dès l'installation si la région doit dépasser ce nombre), puis validée en charge.
- `CLU-15` — La réservation inférieure au plafond (α < 1) n'est admise que sur mesures observées ; α = 1 pour la classe Or.
- `CLU-16` — La classe Argent compte double et la classe Or triple dans la somme. Les bases et services système s'ajoutent à ce calcul.
- `CLU-17` — Le panneau DOIT afficher la capacité restante **après** perte du plus grand domaine de panne, et alerter avant qu'elle ne soit négative.
- `CLU-20` — Après une coupure générale, le redémarrage est automatique et ordonné (déverrouillage des disques, horloge, etcd, bases, stockage objet, puis applications), sans action manuelle au-delà de la mise sous tension ; cible ≤ 30 min.
- `CLU-21` — Auto-cicatrisation : un nœud défaillant est écarté du service par les sondes de santé et ses instances replacées dans la capacité de réserve sans intervention ; au-delà de cette capacité, une alerte (`OBS-01`) demande une action humaine.
- `CLU-22` — Perte du quorum du plan de contrôle (etcd ou base du registre) : procédure écrite et testée de reconstruction depuis la dernière sauvegarde, reprise d'abord en lecture seule puis en écriture après vérification d'intégrité.

## 8. Plan de données

### 8.1 Stratégie des bases

Créer une grappe PostgreSQL de trois instances par site porterait 1 000 sites à 3 000 instances : c'est exclu.

| ID | Exigence |
|---|---|
| DAT-01 | Les applications Bronze et Argent reçoivent **une base et un rôle dédiés** dans des grappes PostgreSQL mutualisées de trois instances ; aucun rôle ne peut lire la base d'autrui. |
| DAT-02 | Les applications Or, et les données de santé, reçoivent une grappe dédiée. |
| DAT-03 | Réplication synchrone par quorum : une réplique confirmée parmi deux (`method: any`, `number: 1`, `dataDurability: required`). Un nœud perdu : les écritures continuent ; deux perdus : elles s'interrompent plutôt que de perdre la garantie `INV-04`. |
| DAT-04 | Un mutualiseur de connexions (PgBouncer) précède chaque grappe mutualisée ; chaque base a des limites de connexions, de durée de requête et de taille. |
| DAT-05 | Une grappe mutualisée est scindée dès qu'elle atteint 100 bases, 70 % de son disque ou ses objectifs de latence. Le seuil de 100 sera ajusté par les essais. |
| DAT-06 | MariaDB suit les mêmes règles d'isolement avec trois membres Galera ; activée seulement si un modèle le demande. |
| DAT-07 | SQLite : une seule instance, mode de reprise sur journal, volume Longhorn, sauvegarde cohérente avant copie. Non éligible aux classes Argent et Or. |
| DAT-08 | Les montées de version majeure sont répétées sur une copie restaurée avant production. |

### 8.2 Stockage objet et médias

| ID | Exigence |
|---|---|
| DAT-09 | Garage : `replication_factor = 3`, mode cohérent (quorums de lecture et d'écriture), trois zones physiques au minimum, clés d'accès distinctes par application et par compartiment. |
| DAT-10 | Envoi d'images, vidéos et documents par envois fractionnés et reprenables, au moyen d'URL présignées de courte durée. |
| DAT-11 | Contrôle du type réel, de la taille, du quota ; analyse antivirus des documents ; les fichiers reçus ne sont jamais exécutés. |
| DAT-12 | Limites de taille par locataire, application et fichier ; nettoyage automatique des envois inachevés et des préfixes temporaires par règles d'expiration. |
| DAT-13 | Garage n'offre ni versionnage ni verrou d'objet : la protection contre l'effacement relève exclusivement des sauvegardes (§16). Aucune application ne doit supposer ces fonctions. |
| DAT-14 | Le chiffrement au repos est assuré par les disques chiffrés ; les données sensibles sont en plus chiffrées par l'application ou le client S3. |
| DAT-19 | La copie entre régions est asynchrone et soumise à `JUR-05` : grappe PostgreSQL répliquée (classe Or) et copie planifiée des objets avec rclone. Son retard est mesuré et alerté. |

### 8.3 Volumes et cache

- `DAT-15` — Longhorn est réservé aux volumes applicatifs ; les bases utilisent du disque local (§6.4).
- `DAT-16` — Les applications Argent et Or DOIVENT être sans état local partagé en écriture : fichiers dans l'objet, sessions dans la base ou Valkey. Sinon elles ne peuvent pas dépasser la classe Bronze.
- `DAT-17` — Valkey ne contient aucune donnée dont la perte soit inacceptable ; isolation par instance pour la classe Or et par préfixe avec droits distincts sinon.

### 8.4 Dimensionnement du stockage

Avec D le volume logique, R le facteur de réplication, u le taux de remplissage maximal et n le nombre de nœuds de stockage :

```text
Capacité brute minimale          C = D × R / u
Capacité par nœud pour pouvoir
reconstruire après une perte     c ≥ D × R / (u × (n − 1)),  avec n ≥ R + 1

Exemple : 1 000 sites × 10 Go = 10 To ; R = 3 ; u = 0,75
  C = 40 To ; avec n = 5 : c ≥ 10 To par nœud, soit 50 To installés
```

`DAT-18` — Alerte à 70 %, blocage des nouvelles allocations à 80 %, procédure d'urgence à 85 %.

### 8.5 Classes de service

| Propriété | Statique | Bronze | Argent | Or |
|---|---|---|---|---|
| Instances applicatives | Mutualisées | 1 | 2 | 3 |
| Base | Aucune | Mutualisée | Mutualisée | Dédiée |
| RTO, perte d'un nœud | ≤ 60 s | ≤ 5 min | ≤ 60 s | ≤ 30 s |
| RPO, perte d'un nœud | 0 | 0 | 0 | 0 |
| Disponibilité mensuelle visée, une région | 99,5 % | 99,0 % | 99,5 % | 99,5 % |
| Interruption mensuelle tolérée (30 j) | 3 h 36 | 7 h 12 | 3 h 36 | 3 h 36 |
| Copie vers une seconde région | Selon politique | Non | Option | Oui (profil P3) |

**Justification des plafonds.** Si un nœud est disponible avec la probabilité a = 0,99 et que les pannes sont indépendantes, un service à quorum deux sur trois atteint 3a²(1−a) + a³ ≈ 99,97 %. Mais énergie et liaisons du site sont communes à tous les nœuds : avec deux passerelles (≈ 99,99 %) et un site disponible à 99,5 %, le produit tombe à environ 99,46 %. Les cibles ci-dessus supposent un site disponible au moins à 99,7 % ; elles DOIVENT être recalculées avec les mesures réelles. Un engagement à 99,9 % exige le multi-régions et une bascule éprouvée.

## 9. Noms souverains et DNS

### 9.1 Extensions

La racine principale est `.bni` ; les extensions `.afriq`, `.zeta` et `.souverain` sont prévues. SouverainNet n'exploite pas une racine mondiale de substitution : chaque extension est une **zone privée faisant autorité**, atteinte par résolution sélective.

| ID | Exigence |
|---|---|
| DNS-01 | La liste des extensions est une donnée de configuration signée ; aucune n'est codée en dur. |
| DNS-02 | **Porte bloquante du lot 0** : vérifier chaque extension dans les candidatures publiées par l'ICANN pour le cycle 2026 (annonce mise à jour le 17 novembre 2026) et parmi les extensions déjà déléguées. En cas de collision actuelle ou probable : changer de nom, ou utiliser un suffixe réservé à l'usage privé (`.internal`) ou un sous-domaine d'un domaine public détenu. Ces extensions ne sont ni réservées ni reconnues mondialement. |
| DNS-03 | Chaque nom est unique dans l'écosystème ; l'unicité est garantie par une contrainte de base de données sur (étiquette, extension). |

Exemples : `monentreprise.bni`, `boutique.bni`, `universite.bni`, `hopital.bni`, `video.afriq`, `client123.zeta`.

**Extensions alignées.** Pour faciliter le repérage, des extensions visuellement proches de celles de l'ICANN peuvent être ajoutées à la liste signée : `.come`, `.nete`, `.orga` et, après vérification, `.infoo`, `.bizz`, `.eduu` ou toute variante future. Elles sont des zones privées comme les autres : un visiteur qui tape `.com` n'arrive jamais chez SouverainNet. Leur ressemblance crée un risque d'hameçonnage qui impose les garde-fous `DNS-17` à `DNS-19`.

### 9.2 Règles de validation

```text
Étiquette : ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$   longueur 2 à 63
Interdits : « -- » en positions 3 et 4 ; noms réservés ; nom complet > 253 octets
Réservés  : www, admin, api, ns, ns1, ns2, dns, mail, smtp, root, localhost,
            sonde, activer, support, securite, souverain (liste administrable)
Casse     : insensible, stockage en minuscules
Caractères accentués : exclus en V2.0 (prévention des homographes)
```

### 9.3 Cycle de vie d'un nom

```text
Parcours nominal
  DISPONIBLE → RÉSERVÉ → ACTIF → EXPIRATION_PROCHE (J-30) → GRÂCE (30 j)
             → RÉTENTION (30 j) → QUARANTAINE (30 j) → DISPONIBLE
Retours et dérivations
  RÉSERVÉ, délai dépassé ou libéré                    → DISPONIBLE
  EXPIRATION_PROCHE, GRÂCE ou RÉTENTION, renouvelé    → ACTIF
  ACTIF, suspendu puis réactivé                       → SUSPENDU → ACTIF
  ACTIF ou SUSPENDU, supprimé                         → QUARANTAINE
```

| État | Résolu | Action possible |
|---|---|---|
| Réservé (72 h par défaut) | Non | Attribuer, libérer, expirer |
| Actif (1 an par défaut) | Oui | Renouveler, transférer, suspendre, supprimer |
| Grâce | Oui, avec alertes au locataire | Renouveler |
| Rétention | Non | Renouveler (restauration complète) |
| Suspendu | Page d'information | Réactiver après motif levé |
| Quarantaine | Non | Aucune ; protège contre la reprise d'un ancien nom |

| ID | Exigence |
|---|---|
| DNS-04 | Fonctions obligatoires : vérification de disponibilité, réservation temporaire, enregistrement, attribution, renouvellement, expiration, suspension, suppression, transfert entre locataires. |
| DNS-05 | Les durées sont paramétrables ; chaque transition est horodatée, attribuée à un auteur et journalisée. |
| DNS-06 | La réservation est atomique : deux demandes simultanées d'un même nom produisent un succès et un conflit. |
| DNS-07 | Un transfert exige l'accord des deux parties ou un acte motivé du super-administrateur ; certificats et accès sont renouvelés. |

### 9.4 Sous-domaines et enregistrements

- `DNS-08` — Sous-domaines illimités dans la limite d'un quota ; types **A, AAAA, CNAME, MX, TXT**. SOA et NS sont gérés par la plateforme.
- `DNS-09` — Contrôles : adresses valides ; CNAME exclusif sur son nom et interdit à l'apex ; MX pointant vers un nom ; aucune boucle ; durée de vie entre 30 s et 86 400 s ; un locataire n'écrit que sous ses noms.
- `DNS-10` — La présence d'un MX ne fournit pas de messagerie : l'hébergement de boîtes est hors périmètre (§2.3).

### 9.5 Service de résolution

```text
Registre (PostgreSQL) → réconciliateur → PowerDNS primaire masqué
                                              │ transferts authentifiés
                          ┌───────────────────┴──────────────────┐
                    Secondaires région A                 Secondaires région B
                          ▲                                      ▲
            dnsdist (DoH / DoT, limitation de débit) ◄── clients SouverainNet
```

| ID | Exigence |
|---|---|
| DNS-11 | Les serveurs répondent **uniquement** pour les zones SouverainNet et la zone publique d'amorçage (`CLI-02`) : aucune récursion, toute autre demande est refusée. La zone d'amorçage est la seule servie sur le port 53 public. |
| DNS-12 | Au moins deux points de résolution par région, sur des passerelles distinctes. |
| DNS-13 | Les enregistrements de passerelle utilisent des contrôles de santé et une durée de vie de 60 s pour écarter une passerelle ou une région défaillante, et orienter vers la région proche. |
| DNS-14 | Vue différenciée : les appareils du réseau local reçoivent les adresses locales ; les autres, les adresses publiques (`INV-08`). |
| DNS-15 | Propagation d'une modification vers tous les secondaires en moins de 60 s ; alerte si les numéros de série divergent plus de 5 min. Le délai d'expiration des zones sur les secondaires est d'au moins 30 jours (`INV-08`). |
| DNS-16 | DNSSEC n'est pas requis en V2.0 : l'intégrité entre client et service repose sur le DNS chiffré authentifié. Un ADR réexaminera ce choix avant l'ouverture à des résolveurs non maîtrisés. |
| DNS-17 | Extensions complémentaires proches des extensions mondiales (`.come`, `.nete`, `.orga`, et toute variante future) sont permises pour faciliter le repérage visuel des sites, à la même condition que `DNS-02` : vérification ICANN avant diffusion. Leur ressemblance volontaire avec `.com`, `.net`, `.org` crée un risque de confusion (`RSK-16`) : la charte de nommage (`JUR-01`) DOIT interdire l'enregistrement d'une étiquette identique à une marque ou à un domaine mondial notoire, sous peine de suspension immédiate ; la page d'un site DOIT rappeler son extension en évidence (bandeau, favicon distinct). |
| DNS-18 | Garde-fous contre l'hameçonnage pour les extensions alignées : (a) refus de toute étiquette identique à une marque ou à un domaine mondial notoire (liste administrable) et de toute étiquette distante d'une lettre d'un nom notoire ; (b) aucun certificat de l'autorité publique n'est jamais demandé pour ces extensions ; (c) elles ne servent jamais à imiter un service tiers, une banque ou une administration ; (d) surveillance des homographes et des étiquettes proches des noms déjà enregistrés. |
| DNS-19 | Affichage de l'extension : le site d'une extension alignée affiche en permanence un bandeau fixe « Site SouverainNet » et son favicon est remplacé par celui de l'écosystème tant que le locataire n'a pas été vérifié ; l'annuaire (`SVC-01`) signale les noms proches. Un signalement d'imitation traité sous 24 h suspend le nom (`EXP-02`). |

## 10. Plateforme d'hébergement

### 10.1 Création d'une application

Formulaire de référence (acquis V1, complété) :

```text
Nom du client      : Boutique Karim
Nom de l'application : boutiquekarim
Extension          : .bni
Type / modèle      : boutique en ligne
Base de données    : PostgreSQL
Espace disque      : 10 Go
RAM maximale       : 1 Go
Processeur maximal : 1 cœur
Classe de service  : Argent
Région principale  : région mère
Sauvegarde         : quotidienne
```

Le système crée automatiquement `boutiquekarim.bni`, puis, dans cet ordre :

1. contrôle des droits, quotas, capacité (`CLU-17`) et disponibilité du nom ;
2. réservation du nom ;
3. espace de noms cloisonné, quotas et politiques réseau ;
4. base de données, compartiment objet, volume, secrets ;
5. déploiement des conteneurs et sondes de santé ;
6. enregistrements DNS, route Caddy, certificat HTTPS ;
7. planification des sauvegardes et supervision ;
8. compte administrateur du client avec mot de passe à définir par lien à usage unique.

`APP-01` — La création est une tâche asynchrone à étapes idempotentes (`INV-07`). En cas d'échec, les ressources créées sont reprises ou compensées ; aucun reliquat orphelin. Objectif : site accessible en moins de 5 minutes.

### 10.2 Cycle de vie

```text
Parcours nominal   BROUILLON → PROVISIONNEMENT → EN_SERVICE
Santé              EN_SERVICE ⇄ DÉGRADÉE
Commandes          EN_SERVICE ⇄ ARRÊTÉE ;  EN_SERVICE ⇄ SUSPENDUE
Fin de vie         tout état stable → SUPPRESSION → SUPPRIMÉE
Anomalie           toute étape → ÉCHEC (cause lisible, reprise possible)
```

`APP-02` — Actions : créer, choisir un modèle, attribuer un domaine et une base, définir les ressources, démarrer, arrêter, redémarrer, activer ou désactiver le site, mettre à jour, revenir à la version précédente, consulter les journaux et les erreurs, générer le lien d'accès et son QR code (§14.1), supprimer. La suppression exige la saisie du nom, produit une sauvegarde finale et conserve les données 30 jours.

### 10.3 Formats de déploiement

| ID | Exigence |
|---|---|
| APP-03 | Entrées acceptées : image OCI poussée dans le registre interne ; dépôt Git interne avec fichier de construction ; archive ZIP d'un site statique. |
| APP-04 | Chaque application est décrite par un manifeste `souverain.yaml` versionné et validé par schéma (annexe A). |
| APP-05 | Construction dans un environnement isolé, sans accès aux secrets de production ; analyse de vulnérabilités ; image désignée par son empreinte et signée. |
| APP-06 | Mise à jour progressive avec sonde de disponibilité ; retour arrière automatique si la nouvelle version échoue. Les migrations de base sont une étape explicite, précédée d'une sauvegarde et compatibles avec la version antérieure. |

### 10.4 Services offerts aux applications

Les identifiants sont injectés par variables d'environnement ; les noms des variables constituent un contrat stable.

| Service | Variables | Contenu |
|---|---|---|
| BD | `DATABASE_URL` | Base dédiée, chiffrement en transit |
| Objets | `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | Compartiment privé et URL présignées |
| Cache | `CACHE_URL` | Valkey |
| File | `QUEUE_URL` | Files applicatives sur Valkey (reconstructibles) ou tables de la base (durables) |
| Temps réel | Routage WebSocket | Connexions longues à travers les passerelles |
| Transcodage | `MEDIA_API_URL`, `MEDIA_TOKEN` | Tâches FFmpeg isolées, profils 240p à 1080p, segments HLS, priorité basse |
| Courriel | `SMTP_URL` | Relais interne de notification ; l'envoi vers l'extérieur est une option soumise à décision |

`APP-07` — Chaque service possède des quotas, une documentation et un exemple exécutable. Le transcodage est limité par une file à concurrence bornée pour ne jamais priver les sites de processeur.

### 10.5 Modèles de déploiement

- `APP-08` — Quatre modèles de sites livrés, simples, rapides et personnalisables : **vitrine, portfolio, boutique simple, présentation d'entreprise**.
- `APP-09` — Modèles techniques pour les types du §2.2, définissant classe, ressources, services et sondes : *statique*, *web avec base*, *PHP avec MariaDB*, *API avec tâches*, *temps réel*, *média*, *données sensibles*.
- `APP-10` — Chaque modèle est livré avec une application d'exemple qui passe les tests de déploiement, sauvegarde et restauration.

### 10.6 Isolement et limites

| ID | Exigence |
|---|---|
| APP-11 | Un espace de noms par application, avec compte de service, secrets, variables, volumes et journaux propres. |
| APP-12 | Réseau fermé par défaut ; seules les connexions déclarées sont ouvertes. Aucun accès aux réseaux de gestion, de grappe ou d'autres locataires ; sorties vers Internet désactivées par défaut. |
| APP-13 | Profil de sécurité restreint : utilisateur non privilégié, aucune élévation, aucun montage de l'hôte, capacités système retirées, système de fichiers racine en lecture seule lorsque possible. |
| APP-14 | Le code non vérifié s'exécute avec une isolation renforcée (classe d'exécution gVisor). |
| APP-15 | Limites de processeur, mémoire, disque, débit, requêtes et processus par application ; une application saturée ne dégrade pas les autres. |

### 10.7 Services transverses de l'écosystème

Annuaire, identité, messagerie, appels, notifications et sorties contrôlées sont décrits au chapitre 18.

## 11. Panneau d'administration et portail

### 11.1 Authentification

| ID | Exigence |
|---|---|
| ADM-02 | Connexion par identifiant et mot de passe (haché en Argon2id), second facteur **obligatoire** pour les comptes plateforme (clé de sécurité ou code à usage unique), codes de secours. |
| ADM-03 | Récupération par lien à usage unique de 30 min, ou procédure hors ligne par codes de secours ; aucune divulgation de l'existence d'un compte. |
| ADM-04 | Après 5 échecs, temporisation croissante puis verrouillage de 15 min, avec limitation par compte et par adresse. |
| ADM-05 | Sessions en témoins `HttpOnly`, `Secure`, `SameSite` strict ; expiration après 15 min d'inactivité (administrateurs) et 12 h au maximum ; liste et révocation des sessions. |
| ADM-06 | Journal des connexions et des actions sensibles, horodaté, exportable, non modifiable depuis l'application (copie vers le site de sauvegarde). |
| ADM-07 | Interface en français, adaptative, accessible au clavier, prête à la traduction ; confirmation explicite des actions destructives. |

### 11.2 Écrans

| Écran | Contenu et actions |
|---|---|
| Tableau de bord | Clients ; sites actifs ; bases ; disque utilisé et disponible ; RAM ; processeur ; température si disponible ; sites en erreur ; sauvegardes récentes ; alertes ; domaines expirant bientôt ; capacité après panne ; état des régions et de l'énergie |
| Clients | Créer, modifier, suspendre, supprimer ; domaines, espace, ressources ; applications, bases, sauvegardes |
| Applications | Actions de `APP-02`, versions, journaux, métriques, variables |
| Domaines | Disponibilité, cycle de vie, enregistrements, transferts |
| Données | Bases, compartiments, volumes, tailles, connexions |
| Sauvegardes | Planification, lancement manuel, restauration, téléchargement, suppression, preuves de test |
| Infrastructure | Régions, nœuds, inscription, maintenance, capacité, énergie |
| Sécurité et audit | Comptes, rôles, sessions, journal, certificats |
| Clients d'accès | Versions publiées, canaux, révocation |
| Services de l'écosystème | État, activation par région, quotas (SMS, appels), approbation des sorties (`SVC-11`) |
| Facturation | Plans tarifaires, relevés, factures, paiements, relances, modèle de coûts (§20.3) |
| Support et abus | Tickets, signalements, décisions, preuves conservées (§20.2) |
| Autonomie | Actions automatiques, disjoncteur, lot de reconstruction, détenteurs de parts, changements (§19, §20.4) |

- `ADM-08` — La suspension d'un locataire coupe l'accès à ses sites (page d'information) sans détruire ses données ; la suppression suit `APP-02`.
- `ADM-09` — La consommation (mémoire, processeur, stockage, trafic) est mesurée par locataire et exportable ; elle alimente la facturation (`FIN-02`).
- `ADM-10` — Les notifications d'état et de tâches arrivent en temps réel par WebSocket.

## 12. Modèle de données du plan de contrôle

| Table | Attributs essentiels et contraintes |
|---|---|
| `users` | id, courriel unique, empreinte du mot de passe, 2FA, état |
| `organizations` | id, nom, état (active, suspendue, supprimée), quotas |
| `memberships` | utilisateur, organisation, rôle ; unicité du couple |
| `regions` | id, code unique, rôle (mère, secondaire), état |
| `nodes` | id, région, série unique, rôles, capacité, état, dernière vie |
| `enrollment_tokens` | empreinte, rôle, région, expiration, consommation unique |
| `domains` | étiquette, extension, organisation, état, échéances ; unicité (étiquette, extension) |
| `dns_records` | domaine, nom, type, valeur, TTL ; contraintes `DNS-09` |
| `applications` | organisation, région, modèle, classe, ressources, état, version désirée |
| `deployments` | application, empreinte d'image, manifeste, auteur, résultat |
| `databases`, `buckets`, `volumes` | application, moteur ou type, emplacement, quota, référence au secret |
| `certificates` | nom, numéro de série, expiration, état |
| `backup_policies`, `backups`, `restores` | cible, horaire, rétention, taille, somme de contrôle, état, dernier test |
| `jobs` | type, clé d'idempotence unique, étapes, état, tentatives, erreur |
| `outbox_events` | agrégat, événement, publication |
| `alerts` | règle, gravité, ressource, ouverture, acquittement, clôture |
| `audit_log` | auteur, action, ressource, avant et après sans secrets, adresse, date, chaînage d'empreintes |
| `client_releases` | plateforme, version, empreinte, signature, canal, révocation |
| `usage_samples` | organisation, ressource, période, quantité |
| `plans`, `invoices`, `payments` | plan tarifaire versionné ; facture numérotée sans trou, lignes, taxes ; paiement, mode, référence |
| `support_tickets`, `abuse_reports` | demandeur, gravité, état, délais ; objet signalé, décision, preuves, recours |
| `remediation_actions` | ressource, action autorisée, tentative, résultat, disjoncteur |
| `change_requests` | description, risque, plan de retour, fenêtre, approbation, résultat |
| `egress_rules` | application, domaine autorisé, approbateur, expiration |

| ID | Exigence |
|---|---|
| ADM-11 | Identifiants UUID version 7 ; dates en UTC ; suppression logique pour les objets référencés par l'audit. |
| ADM-12 | Les secrets ne figurent jamais en clair dans la base : seules des références ou des valeurs chiffrées. |
| ADM-13 | Toute modification de l'état désiré écrit la donnée et son événement dans la même transaction ; les réconciliateurs appliquent puis vérifient l'état réel et signalent toute dérive (`INV-05`). |

## 13. Interfaces de programmation

| ID | Exigence |
|---|---|
| API-01 | REST sous `/api/v1`, contrat OpenAPI 3.1 écrit **avant** le code, clients générés depuis le contrat. |
| API-02 | Erreurs au format « Problem Details » (RFC 9457) avec code stable et identifiant de corrélation. |
| API-03 | Pagination par curseur ; filtres explicites ; horodatages ISO 8601. |
| API-04 | En-tête `Idempotency-Key` obligatoire sur les créations ; opérations longues : réponse 202 et tâche suivie. |
| API-05 | Jetons d'API à portée limitée, expirables et révocables ; limitation de débit ; versions antérieures maintenues 12 mois après annonce. |
| API-06 | Événements en temps réel et crochets sortants signés, avec reprises bornées. |

| Ressource | Opérations principales |
|---|---|
| `/auth` | Connexion, second facteur, récupération, sessions |
| `/organizations` | Créer, lire, modifier, suspendre, supprimer, quotas, membres |
| `/domains` | `GET /check`, réserver, attribuer, renouveler, transférer, suspendre |
| `/domains/{id}/records` | Gestion des enregistrements |
| `/applications` | Créer, actions de cycle de vie, déploiements, journaux, métriques |
| `/databases`, `/buckets` | Créer, lire, renouveler les identifiants, supprimer |
| `/backups`, `/restores` | Lancer, lister, restaurer, télécharger, purger |
| `/regions`, `/nodes` | Inscrire, approuver, cordonner, vidanger, retirer |
| `/jobs`, `/alerts`, `/audit`, `/usage` | Suivi, acquittement, consultation, export |
| `/client-releases`, `/bootstrap` | Publication et configuration signée des clients |
| `/billing` (plans, invoices, payments) | Plans, relevés, factures, paiements, export comptable |
| `/support`, `/abuse` | Tickets ; signalement public sans compte, décision, recours |
| `/changes`, `/remediations` | Demandes de changement ; actions automatiques et disjoncteur |
| `/egress` | Demandes et approbations de sorties contrôlées |

## 14. Client d'accès et activation

### 14.1 Principe et contrainte d'amorçage

Ce parcours décrit l'installation d'un client natif (niveau N2 de l'échelle d'activation, §14.7) ; le niveau N0 (§14.5) ouvre le site avant toute installation. Un appareil sans client ne peut pas résoudre `boutique.bni` : aucune page SouverainNet ne peut s'afficher à cette adresse. La logique « un lien, un Oui, le site s'ouvre » est donc réalisée par une **adresse d'amorçage** atteignable sur l'Internet ordinaire, servie par les passerelles du MOA.

```text
Lien partagé : https://acces.<domaine-public-du-MOA>/ouvrir/boutique.bni
        │
        ├─ Client déjà actif ? (sonde https://sonde.bni/) ──oui──► https://boutique.bni
        │
        └─ non ──► « Pour accéder à ce site, veuillez cliquer sur Oui. »   [ Oui ]
                       │
                       ▼  détection de la plateforme, fichier signé
                   Installation + confirmations du système
                       ▼
                   Vérification automatique ──► redirection vers boutique.bni
```

| ID | Exigence |
|---|---|
| CLI-01 | La page affiche exactement : « Pour accéder à ce site, veuillez cliquer sur Oui. » et le bouton `[ Oui ]`, avec un lien discret « Ce que cela installe » (composants, certificat, données, suppression). |
| CLI-02 | Le domaine d'amorçage utilise un certificat public ; sa zone est servie par les serveurs de noms du MOA ; il ne sert que l'activation, les téléchargements et la configuration signée. |
| CLI-03 | Amorçages de repli : QR code, portail du réseau local, fichier distribué avec empreinte vérifiable. |
| CLI-04 | Après activation, tout site de l'écosystème s'ouvre sans nouveau message ni installation. |
| CLI-05 | La redirection n'accepte qu'un nom valide appartenant aux extensions déclarées (aucune redirection ouverte). |
| CLI-17 | La sonde d'activité concerne les clients système ; elle est testée face aux restrictions d'accès au réseau local des navigateurs, avec un lien de repli « J'ai déjà activé ». Sur mobile, la page ouvre l'application par lien profond ; juste après l'installation, un second appui sur le lien peut être nécessaire. |

### 14.2 Comportement obligatoire

| ID | Le client DOIT |
|---|---|
| CLI-06 | Résoudre uniquement les extensions de la configuration signée (`INV-02`) ; ne recevoir aucune autre requête. |
| CLI-07 | Ne pas acheminer le trafic des services classiques, ni bloquer ou ralentir Google, WhatsApp, Facebook, YouTube, les banques ou tout autre service. |
| CLI-08 | Occuper au plus 20 Mo installés (bureau) et 40 Mo (mobile), au plus 30 Mo de mémoire au repos (bureau), sans activité périodique plus d'une fois par heure hors requêtes. |
| CLI-09 | N'afficher aucune icône VPN permanente. |
| CLI-10 | Offrir « Désactiver » en deux actions et une désinstallation qui restaure l'état antérieur, certificat compris. |
| CLI-11 | Se mettre à jour par paquets signés, avec retour arrière et refus des versions révoquées ou plus anciennes. |
| CLI-12 | Obtenir la liste des points de résolution par un fichier signé, mis en cache, renouvelable et testé en rotation de clé. |
| CLI-13 | Ne collecter aucune télémétrie par défaut ni historique de navigation. Les journaux de résolution, côté serveur, ont des adresses tronquées et 7 jours de conservation, hors investigation motivée. |

### 14.3 Réalisation par plateforme

| Plateforme | Résolution sélective | Confiance HTTPS | Actions de l'utilisateur | Priorité |
|---|---|---|---|---|
| Windows 10/11 pris en charge | Service local + règles NRPT par extension | Magasin machine, autorité contrainte | Oui, ouvrir le fichier, confirmation d'élévation | V2.0 |
| Android | Accès de base sans installation par la passerelle (`CLI-18`) ; **application navigateur intégrée** optionnelle pour la résolution native (proxy local interne à l'application, aucune modification du système) | Autorité embarquée dans la seule application | Aucune pour l'accès de base ; installation de l'application pour l'option | V2.0, option après prototype |
| Linux | Interface virtuelle, domaines de routage `systemd-resolved` | Magasin système et navigateur | Oui, installation avec privilège | V2.0 |
| macOS | Fichiers `/etc/resolver` vers le résolveur local | Trousseau système | Oui, installation, mot de passe | Lot ultérieur |
| iOS / iPadOS | Application navigateur intégrée (à valider) ; sinon réglage DNS activé par l'utilisateur | Application, ou profil avec confiance activée manuellement | Variable selon l'option | Étude puis lot ultérieur |

**Décision Android (ADR-24, proposée).** Le « DNS privé » système enverrait toutes les requêtes au résolveur de l'écosystème, en violation de `INV-02`. Un service VPN local affiche une icône de clé, en violation de `CLI-09`, et entre en concurrence avec un VPN de l'utilisateur. Depuis Android 11, une application ne peut plus provoquer l'installation d'une autorité de certification : elle doit être ajoutée dans les réglages. L'application navigateur intégrée évite ces trois obstacles ; sa limite est que les sites s'ouvrent **dans cette application**, pas dans le navigateur habituel. Un prototype du lot 0 DOIT prouver la résolution, la validation des certificats, les cookies, l'envoi de fichiers, la vidéo et les liens profonds. Le mode VPN local reste une option que le MOA ne peut activer qu'en levant explicitement `CLI-09`.

**Navigateurs.** Les navigateurs peuvent employer leur propre DNS chiffré et ignorer les réglages du système ; une adresse tapée sans `https://` peut devenir une recherche. Le client DOIT diagnostiquer ces cas, guider l'utilisateur sans modifier ses préférences à son insu, et la matrice de tests couvre Chrome, Edge, Firefox et Safari. Une extension de navigateur reste facultative : elle ne couvre que son navigateur et ne remplace pas le résolveur.

### 14.4 Composant de bureau

```text
Applications ─► résolveur du système ─┬─ autres noms ─► DNS habituel (inchangé)
                                      └─ .bni .afriq .zeta .souverain
                                             ▼
                                  souverain-agent (adresse de bouclage)
                                             ▼  DNS chiffré authentifié
                                  Résolveurs SouverainNet
```

- `CLI-14` — L'agent écoute uniquement sur une adresse de bouclage, avec les privilèges minimaux, et rejette tout nom hors configuration.
- `CLI-15` — Sans réseau mondial, il utilise les résolveurs du réseau local (`INV-08`, `DNS-14`).
- `CLI-16` — Avant toute modification, il sauvegarde la configuration concernée ; un test compare l'état avant installation et après suppression.

### 14.5 Passerelle sans installation : chemin par défaut

La V2.0 traitait l'accès sans client comme une option désactivée. La V2.1 l'érige en **chemin normal** (`INV-09`, `ADR-21`) : le lien d'activation ouvre le site directement par la passerelle, sans aucune installation, avant même de proposer le client complémentaire.

```text
Lien partagé : https://acces.<domaine-public-du-MOA>/ouvrir/boutique.bni
   │
   ├─ 1. La passerelle sert immédiatement le site, par relais HTTP, sous ce même domaine
   │      (le visiteur voit le contenu ; aucune installation requise)
   │
   └─ 2. Bandeau discret : « Installer l'accès direct pour une navigation plus rapide,
          même hors connexion. »  [ Oui ]  [ Plus tard ]
             │ accepté
             ▼
        Application web progressive (PWA) : icône, hors connexion (§14.6), notifications
        ou, sur ordinateur, agent complet avec résolution système (§14.4)
```

| ID | Exigence |
|---|---|
| CLI-18 | L'accès par défaut à un site NE DOIT PAS exiger d'installation : le relais de la passerelle sert le contenu immédiatement. Le client complémentaire (résolution système, mise en cache, notifications) PEUT être proposé ensuite, sans jamais bloquer l'accès immédiat. |
| CLI-19 | Une installation totalement silencieuse — sans aucune confirmation visible à l'utilisateur — est refusée par conception sur chaque plateforme prise en charge (Android, iOS, Windows, macOS) : c'est une protection du système d'exploitation, non un choix du fournisseur, et `INV-03` l'exige de toute façon. L'architecture réduit donc le nombre d'étapes visibles à son minimum technique plutôt que de prétendre les supprimer. |
| CLI-20 | Le MOA s'enregistre comme développeur vérifié auprès des programmes qui l'exigent (`ADR-23`) afin de limiter les frictions de chargement latéral sur Android lors du déploiement mondial de 2027 ; ceci ne dispense pas de maintenir le chemin sans installation (`CLI-18`). |
| CLI-21 | Résilience face à un blocage réseau : au moins deux domaines d'amorçage indépendants, plusieurs adresses de passerelle, et chiffrement du nom de serveur (ECH) lorsque le navigateur le permet, pour réduire le blocage par inspection du trafic. Un blocage déterminé au niveau d'un État DEVRAIT être anticipé par une distribution hors ligne (QR code, fichier signé transmis localement) mais NE PEUT PAS être garanti contre toute mesure : le document ne promet pas de contournement absolu. |

### 14.6 Navigation hors connexion par site

Lorsque le manifeste d'une application porte un niveau `offline` autre que `aucun` (`APP-17`, `CLI-30`), le client (agent de bureau ou application web progressive) met en cache les pages et ressources statiques déclarées lors d'une première visite en ligne ; elles restent consultables sans réseau ensuite. Les actions d'écriture effectuées hors connexion sont mises en file et synchronisées dès le retour du réseau, local ou mondial.

| ID | Exigence |
|---|---|
| CLI-22 | Le quota par défaut est de 100 Mo par site, ajustable dans le manifeste et dans les réglages du client ; au-delà, les ressources les plus anciennes sont écartées. |
| CLI-23 | La mise en cache hors connexion ne s'applique qu'au contenu que le locataire a explicitement déclaré ; elle ne contourne ni les droits d'accès ni le chiffrement des données sensibles. |
| CLI-24 | L'état « hors connexion, données non synchronisées » est visible à l'utilisateur ; une synchronisation échouée ne doit jamais faire disparaître silencieusement une action en attente. |
| CLI-30 | **Niveaux d'accès hors Internet**, choisis par le locataire au déploiement dans le manifeste (`APP-17`) : `L` lecture (pages et ressources déclarées, en cache) ; `A` actions (niveau L, plus file d'écritures différées synchronisées au retour du réseau) ; `N` navigation complète sans Internet (niveau A, plus accès à un îlot local ou à la région par le réseau local, §14.8). Le niveau par défaut est `aucun`. |

### 14.7 Échelle d'activation et installation prudente

Le visiteur n'avance sur l'échelle que si le niveau précédent ne suffit pas à ouvrir le site. Aucun niveau n'est franchi sans son accord, sauf le niveau N3 qui relève de l'organisation propriétaire de l'appareil.

| Niveau | Mécanisme | Geste du visiteur | Installation |
|---|---|---|---|
| N0 | Relais de la passerelle sous le domaine public d'amorçage (§14.5) | Un clic sur le lien | Aucune |
| N1 | Application web progressive (icône, cache, notifications) | « Oui » | Aucune installation native |
| N2 | Client natif (§14.3) ; résolution complète sans passer par la passerelle | « Oui », puis confirmations imposées par le système | Oui |
| N3 | Déploiement administré sur une flotte d'appareils gérée par une organisation (outil de gestion de parc) | Aucun pour l'utilisateur ; décision de l'organisation | Silencieuse **pour l'organisation consentante** |
| N4 | Distribution hors ligne (QR code, fichier signé, îlot local) | Ouverture du fichier ou du code | Selon l'appareil |

| ID | Exigence |
|---|---|
| CLI-25 | Le lien d'activation ouvre le site au niveau N0 sans attendre ; la proposition d'un niveau supérieur s'affiche **après** l'ouverture, une seule fois par session, sans bloquer la navigation. |
| CLI-26 | Le paquet N3 (MSI ou PKG signé, application Android pour gestion de parc) est destiné aux seules organisations qui administrent leurs appareils ; il porte une désinstallation complète et un journal local. Il n'est jamais proposé à un visiteur. |
| CLI-27 | **Android** : le MOA s'inscrit au programme de vérification des développeurs (`ADR-23`). D'après les annonces de Google, les applications installées hors magasin par des développeurs non vérifiés sont soumises à une attente d'au moins 24 h ; à partir d'Android 12, un lien d'application non vérifié ouvre le navigateur et non l'application. Le niveau N0 reste donc le chemin de référence ; le prototype du lot 0 (`TST-42`) mesure l'effet réel. |
| CLI-28 | **Blocage local des noms** : lorsqu'un résolveur local refuse les noms hors de la racine de l'ICANN, le client emploie dans l'ordre : (1) le relais de la passerelle sous un domaine public (N0) ; (2) le DNS chiffré vers nos résolveurs sur le port 443 ; (3) le second domaine d'amorçage (`AUT-16`) ; (4) la distribution hors ligne (N4). Aucune technique de dissimulation du trafic n'est employée ; un blocage déterminé d'un réseau ou d'un État ne peut être garanti contourné (`JUR-11`). |
| CLI-29 | Lorsqu'un blocage majeur impose le niveau N2, **le « Oui » du visiteur vaut consentement à toute la procédure** : le client enchaîne sans nouvelle page SouverainNet les étapes nécessaires et ne laisse apparaître que les confirmations que le système impose lui-même (§14.3). Chaque étape est annulable ; `CLI-10` demeure. |

### 14.8 Îlot local

Un îlot local (profil P4) est une machine du MOA placée près d'une communauté qui n'a pas d'accès fiable à Internet ; il réplique **en lecture seule** les seuls sites dont le manifeste porte `offline.level: N`.

| ID | Exigence |
|---|---|
| CLI-31 | L'îlot appartient au MOA (`INV-01`), est inscrit comme un nœud (`CLU-04`) et ne détient jamais la source de vérité : ses données sont une copie asynchrone de la région principale (`CLU-19`). |
| CLI-32 | Les écritures faites sur l'îlot sont mises en file et transmises à la région principale au retour du réseau ; les conflits sont tranchés à la source, jamais sur l'îlot, et signalés à l'utilisateur (`CLI-24`). |
| CLI-33 | Les appareils du réseau local de l'îlot reçoivent ses adresses par la vue différenciée (`DNS-14`) ; un site non répliqué affiche un message clair « disponible seulement avec Internet ». |
| CLI-34 | L'îlot est surveillé comme tout nœud, sa capacité de stockage est plafonnée par site répliqué, et son retrait suit `CLU-05`. |

## 15. Certificats et sécurité

### 15.1 Infrastructure de clés

```text
Racine SouverainNet  (hors ligne, support matériel, 10 ans, 2 copies scellées)
   └─ Intermédiaire par région  (step-ca, 2 ans, contrainte de noms)
         └─ Certificats de sites  (ACME, 30 à 90 jours, renouvellement à 2/3)
Chaîne distincte : identités internes (mTLS, nœuds, services)
```

| ID | Exigence |
|---|---|
| PKI-01 | La racine et les intermédiaires publics à l'écosystème portent une contrainte de noms critique limitée aux extensions déclarées : ils ne doivent permettre d'usurper aucun autre site. |
| PKI-02 | Test bloquant sur chaque plateforme et navigateur : un certificat signé pour un nom hors écosystème est refusé. Une combinaison qui l'accepte n'est pas prise en charge. |
| PKI-03 | HTTPS obligatoire, redirection HTTP, TLS 1.2 au minimum et 1.3 préféré ; chaque passerelle obtient ses certificats par ACME avec validation DNS via PowerDNS (module Caddy audité et figé). |
| PKI-04 | Cérémonie des clés écrite, avec témoin ; procédures répétées de renouvellement d'intermédiaire, de remplacement de racine et de compromission. |
| PKI-05 | Alerte si un certificat de site expire sous 10 jours ou un intermédiaire sous 180 jours. |
| PKI-06 | Ajouter une extension impose de vérifier la contrainte de noms et, si nécessaire, de publier une nouvelle chaîne avant d'activer l'extension. |

- `PKI-11` — La page d'amorçage et ses domaines (`AUT-16`) emploient deux émetteurs publics distincts configurés à l'avance ; l'expiration d'un certificat d'amorçage déclenche une alerte à 30 jours.
- `PKI-10` — Une région isolée DOIT pouvoir renouveler ses certificats : la validation ACME ne doit pas dépendre du DNS primaire de la région mère (zone de validation locale déléguée, ou autre méthode locale figée par ADR au lot 0).

### 15.2 Passerelles

Caddy est le point d'entrée de tous les sites. Il DOIT : recevoir les requêtes HTTPS, identifier le domaine, diriger vers le service correspondant, gérer les certificats, servir les fichiers statiques, rediriger HTTP vers HTTPS et protéger les applications.

- `PKI-07` — La configuration est générée depuis le registre, validée puis appliquée de façon atomique par une API d'administration non exposée ; la dernière configuration valide est conservée localement.
- `PKI-08` — Limitation de débit, bornes de taille et de durée, en-têtes de sécurité, WebSockets, journaux d'accès à conservation limitée.
- `PKI-09` — Deux passerelles actives par région. Lorsque le réseau et l'opérateur le permettent, leurs adresses sont flottantes (VRRP) et basculent en quelques secondes ; sinon plusieurs enregistrements d'adresse et le retrait par `DNS-13` bornent la coupure.

### 15.3 Modèle de menaces

| Menace | Exemple | Contre-mesures principales |
|---|---|---|
| Usurpation | Faux client, faux nœud, faux site d'activation | Signatures, mTLS, `CLU-04`, empreintes publiées |
| Altération | Image ou configuration modifiée | Images signées vérifiées à l'admission, Git signé, journal chaîné |
| Répudiation | Action niée | Audit nominatif, horloge fiable |
| Divulgation | Accès entre locataires, disque volé | `APP-12`, rôles de base distincts, chiffrement |
| Déni de service | Saturation réseau ou ressources | Quotas, limitation, filtrage ; **la saturation volumétrique de la liaison ne peut être absorbée sans l'opérateur** |
| Élévation de privilèges | Évasion de conteneur | `APP-13`, `APP-14`, correctifs |
| Rançongiciel ou initié | Effacement des données et sauvegardes | Séparation des rôles, `BAK-05`, copie déconnectée |
| Chaîne d'approvisionnement | Dépendance piégée | Versions figées par empreinte, inventaire logiciel, miroir |
| Atteinte physique | Vol de machine | `INF-07`, `CLU-08`, disques chiffrés |
| Compromission de l'autorité | Certificats frauduleux | Racine hors ligne, contraintes de noms, `PKI-04` |

### 15.4 Contrôles transverses

| ID | Exigence |
|---|---|
| SEC-01 | Pare-feu à refus par défaut sur chaque nœud et en bordure ; aucune base exposée ; aucun SSH public ; aucun panneau accessible sans authentification. Le panneau n'est joignable que par le réseau de gestion ou le VPN d'administration ; le portail locataire peut être publié dans l'écosystème. |
| SEC-02 | Secrets chiffrés au repos dans la grappe et dans Git (SOPS avec clés `age`), injectés à l'exécution, renouvelables, jamais journalisés. |
| SEC-03 | Chiffrement des disques de tous les nœuds ; déverrouillage lié au matériel ou par procédure documentée compatible avec le redémarrage après coupure. |
| SEC-04 | Correctifs : faille critique exploitée sous 72 h, critique sous 7 j, élevée sous 30 j ; fenêtre mensuelle pour le reste. |
| SEC-05 | Inventaire logiciel (SBOM), analyse des dépendances et images à chaque construction ; blocage des failles critiques sans dérogation datée. |
| SEC-06 | Protection contre les attaques courantes du web (injection, scripts intersites, falsification de requêtes, contrôle d'accès) vérifiée selon l'OWASP ASVS niveau 2. |
| SEC-07 | Comptes d'administration nominatifs, moindre privilège, procédure de secours scellée et alerte à son emploi. |
| SEC-08 | Audit de sécurité par un tiers qualifié avant l'ouverture aux données réelles, puis chaque année ; aucune faille critique ou élevée ouverte à la réception. |
| SEC-09 | Plan de réponse aux incidents : qualification, confinement, preuve, information des personnes et autorités concernées, retour d'expérience. |
| SEC-10 | Pare-feu applicatif (Coraza, règles OWASP CRS) sur chaque passerelle : mode détection pendant deux semaines par site, puis blocage ; liste de dérogations par site, datée et approuvée. |
| SEC-11 | Admission : toute image est signée (cosign) et déployée par empreinte ; Kyverno refuse les images non signées, les conteneurs privilégiés, les montages de l'hôte et les registres hors écosystème. |
| SEC-12 | Détection à l'exécution (Falco) : alerte sur l'ouverture d'un interpréteur de commandes dans un conteneur, la lecture de secrets, l'écriture hors des volumes et les connexions sortantes inattendues. |
| SEC-13 | Les fichiers téléversés dans les applications des locataires sont analysés par ClamAV avant publication ; les signatures proviennent du miroir interne (`OBS-07`). |
| SEC-14 | Le partage de Shamir 3 sur 5 (`CNT-02`) protège les secrets maîtres ; la reconstitution exige trois détenteurs présents et est journalisée. |

| Clé ou secret | Conservation | Renouvellement |
|---|---|---|
| Racine de certification | Hors ligne, deux lieux | Selon `PKI-04` |
| Intermédiaires | step-ca, protégé | Tous les 2 ans maximum |
| Signature des clients et configuration | Support matériel hors grappe | Rotation annuelle de la clé de configuration, avec recouvrement |
| Jeton de grappe et chiffrement des secrets | Coffre du MOA + nœuds serveurs | Annuel et après incident |
| Mots de passe de sauvegarde | Coffre hors ligne, deux détenteurs désignés | Après départ ou incident |
| Identifiants applicatifs | Secrets chiffrés | 90 j recommandé, immédiat si exposition |

## 16. Sauvegarde et reprise

### 16.1 Règle de protection

Une réplique n'est pas une sauvegarde : elle propage les suppressions. La plateforme applique **trois copies, deux supports, une hors site**, plus une copie immuable ou déconnectée.

| Donnée | Méthode | Fréquence | Rétention minimale |
|---|---|---|---|
| PostgreSQL | Journaux (WAL) en continu + sauvegarde de base | Continu, `archive_timeout` 5 min ; base quotidienne | 30 j avec reprise à un instant donné |
| MariaDB | Sauvegarde physique + journaux binaires | Quotidienne ; journaux ≤ 15 min | 30 j |
| Objets et médias importants | Copie incrémentale vers le site distant puis restic | Horaire (Or), quotidienne (autres) | 30 j + 8 hebdomadaires |
| Volumes et fichiers | Instantané cohérent puis restic | Quotidienne | 30 j + 8 hebdomadaires |
| Base du plan de contrôle (comptes, registre) | Comme PostgreSQL | Continu | 90 j |
| etcd | Instantanés envoyés hors grappe | Toutes les 6 h | 14 j |
| Configuration et manifestes | Git répliqué sur le site distant | À chaque changement | Historique complet |
| Certificats et clés d'autorité | Export chiffré hors ligne | À chaque changement | Validité + 1 an |
| Journaux d'audit | Export en ajout seul | Horaire | 1 an, à ajuster selon le droit |

### 16.2 Exigences

| ID | Exigence |
|---|---|
| BAK-01 | Toute application active est sauvegardée **automatiquement chaque jour** ; une sauvegarde **complète** de référence est produite ou vérifiée **chaque semaine**. |
| BAK-02 | Fonctions : sauvegarde manuelle et automatique, restauration complète, restauration d'une seule base, restauration à un instant donné (PostgreSQL), téléchargement chiffré, suppression d'une ancienne sauvegarde selon la rétention. |
| BAK-03 | Une restauration d'application recrée de manière cohérente base, objets, volumes, secrets, configuration et noms, vers l'emplacement d'origine ou un espace isolé. |
| BAK-04 | Chiffrement avant sortie du site ; sommes de contrôle ; vérification d'intégrité hebdomadaire. |
| BAK-05 | Le site de sauvegarde maintient des **instantanés ZFS qu'aucune identité de la grappe ne peut détruire** ; dépôts restic en ajout seul ; purge exécutée côté sauvegarde ; copie déconnectée hebdomadaire. Le dépôt S3 qui reçoit les journaux PostgreSQL, hébergé sur ce site, est couvert par les mêmes instantanés. |
| BAK-06 | Restauration automatique d'un échantillon chaque semaine ; de chaque classe chaque mois ; exercice de perte d'un site chaque semestre. Une sauvegarde jamais restaurée n'est pas déclarée valide. |
| BAK-07 | Alerte si une sauvegarde échoue, est absente depuis 26 h ou si l'archivage des journaux accuse plus de 15 min de retard. |
| BAK-08 | La configuration de la supervision (règles d'alerte, tableaux de bord, inventaire) et le registre d'images sont sauvegardés avec la même rigueur que les données applicatives (`BAK-01` à `BAK-05`). |
| BAK-09 | Les bases de la messagerie, de l'identité et de la facturation (§18, §20.3) sont sauvegardées comme les données de classe Or ; les factures sont conservées selon le droit applicable (`FIN-02`). |
| BAK-10 | Le lot de reconstruction (`AUT-13`) et les parts de Shamir (`CNT-02`) sont conservés hors ligne en deux lieux, vérifiés chaque trimestre. |

### 16.3 Objectifs de reprise

| Scénario | RPO | RTO |
|---|---|---|
| Panne d'un disque ou d'un nœud | 0 (`INV-04`) | Selon la classe (§8.5) |
| Erreur logique ou suppression, base PostgreSQL | ≤ 5 min | ≤ 4 h |
| Erreur logique, fichiers | ≤ 24 h (1 h en Or pour les objets) | ≤ 8 h |
| Perte d'une région, profil P3, classe Or | ≤ 5 min | ≤ 4 h, bascule manuelle |
| Perte d'un site, une seule région | ≤ 5 min (bases), ≤ 24 h (fichiers) | ≤ 24 h **si** le matériel de reprise est disponible |
| Compromission générale | ≤ 7 j au pire (copie déconnectée) | ≤ 72 h |

### 16.4 Capacité de sauvegarde

```text
V ≈ D × (1 + τ × j) × m
D = 10 To protégés ; τ = 2 % de changement quotidien ; j = 30 jours ; marge m = 1,5
V ≈ 24 To utiles sur le site de sauvegarde (à ajuster : taux mesuré, déduplication, hebdomadaires)
```

## 17. Surveillance et exploitation

### 17.1 Éléments surveillés

Conteneurs, bases, réplication, disque, RAM, processeur, température, Caddy, DNS, certificats, sauvegardes, disponibilité de chaque site, erreurs applicatives, liaisons, énergie, horloge, capacité de réserve.

| Alerte | Seuil initial | Gravité |
|---|---|---|
| Site indisponible | 3 contrôles consécutifs de 30 s | Haute |
| Taux d'erreurs 5xx | > 2 % pendant 5 min | Moyenne |
| Nœud injoignable | > 60 s | Haute |
| Quorum perdu ou menacé | Immédiat | Critique |
| Réplication de base en retard | > 30 s ou réplique synchrone absente | Haute |
| Disque | 70 %, 80 %, 85 % | Moyenne à critique |
| Mémoire d'un nœud | > 90 % pendant 10 min | Moyenne |
| Température | Seuil du constructeur moins 10 °C | Haute |
| DNS | Échec de résolution ou séries divergentes | Haute |
| Batterie | < 40 %, puis < 20 % | Haute à critique |
| Sauvegarde | Règle `BAK-07` | Haute |
| Température ou humidité du local | Seuil constructeur moins 10 °C ; humidité hors 20 à 80 % ; eau ou fumée détectée | Haute à critique |
| Groupe électrogène | Échec de l'essai mensuel ou carburant < 24 h | Haute |
| Domaine d'amorçage | Expiration sous 90 jours (`AUT-16`) ; certificat sous 30 jours (`PKI-11`) | Haute |
| Remédiation | Disjoncteur déclenché (`AUT-09`) | Critique |

| ID | Exigence |
|---|---|
| OBS-01 | Toute anomalie crée une alerte dans le tableau de bord, avec cause probable, ressource et procédure. |
| OBS-02 | Les alertes hautes et critiques sont aussi envoyées hors bande (modem SMS possédé, courriel, signal local). |
| OBS-03 | Un observateur extérieur à la région, sur une machine du MOA reliée par une autre liaison, surveille la supervision elle-même. |
| OBS-04 | Journaux structurés, cloisonnés par locataire, sans secrets ni données de santé ; conservation 30 j (applications) et 1 an (audit). |
| OBS-05 | Mesure des objectifs de service et du budget d'erreur par classe ; rapport mensuel. |
| OBS-06 | Un guide d'intervention par alerte critique, testé ; compte rendu après incident sous 5 jours ouvrés. |
| OBS-07 | Miroirs internes des paquets système, images et dépendances permettant d'installer, réparer et redéployer **sans Internet**. |
| OBS-08 | Une reconstruction complète d'une région depuis des machines vierges, sans recours à Internet au-delà des miroirs internes (`OBS-07`), est démontrée et chronométrée. |
| OBS-09 | Les capteurs d'environnement (`INF-18`), l'énergie produite et consommée, l'état des batteries, du groupe électrogène et des onduleurs (`INF-09`) sont mesurés chaque minute et conservés 1 an. |
| OBS-10 | L'état de chaque liaison d'opérateur (latence, perte, débit) est mesuré en continu depuis l'intérieur et depuis l'observateur extérieur (`OBS-03`) ; la bascule vers la liaison de secours est automatique. |
| OBS-11 | Les indicateurs d'autonomie du §3.2 sont calculés automatiquement et publiés dans le rapport mensuel (`OBS-05`). |
| OBS-12 | Les actions automatiques (`AUT-12`) et les changements (`EXP-06`) apparaissent dans le journal d'audit et dans le tableau de bord. |

## 18. Services de l'écosystème

Au-delà d'une application par locataire, certains services sont communs à tout l'écosystème et rendus par la centrale elle-même (`INV-01`). Aucun ne s'appuie sur un fournisseur extérieur dans sa chaîne d'exécution ; les rares dépendances résiduelles sont inscrites au §2.5. Les composants nommés sont des **choix de référence** (§6.3) dont les versions sont figées au lot 0 après vérification.

```text
                 Visiteurs et applications hébergées
                              │
   ┌──────────┬───────────────┼───────────────┬──────────────┐
 Annuaire   Identité     Messagerie      Appels        Notifications
 et recherche (OIDC)    et courriel     (STUN/TURN)   (Web Push, ntfy, SMS)
   └──────────┴───────────────┴───────────────┴──────────────┘
        applications ordinaires du plan d'hébergement (classe Argent minimum)
        mêmes quotas, sauvegardes, supervision et isolement que les autres (§10.6, §16, §17)
```

### 18.1 Découverte et identité

| ID | Exigence |
|---|---|
| SVC-01 | Annuaire et moteur de recherche interne des sites actifs, par nom, catégorie et mots-clés déclarés ; aucune indexation sans le consentement du locataire. La recherche en texte intégral emploie PostgreSQL (`ADR-26`) ; un site peut se retirer à tout moment. |
| SVC-02 | Identité unique de visiteur (« compte souverain »), fournie selon le protocole OpenID Connect (`ADR-27`) ; une application l'adopte si elle le souhaite, jamais par obligation. Le compte peut être supprimé ; ses données exportées (`JUR-07`). |
| SVC-03 | Le compte souverain accepte un second facteur facultatif pour les visiteurs, **obligatoire** pour les comptes de locataires (`ADM-02`). La récupération suit `ADM-03`. |
| SVC-04 | Portail public d'état des services (disponibilité par région, incidents en cours et passés), hébergé **hors de la région qu'il décrit** (`OBS-03`), et canal de support pour les locataires (§20.2). |

### 18.2 Communication

| ID | Exigence |
|---|---|
| SVC-05 | Notifications : canal `SMS` via les modems du MOA (`SVC-10`) pour les alertes d'exploitation, canal `Web Push` (`ADR-22`) et canal `UnifiedPush` (`SVC-09`) pour les applications hébergées ; aucun n'est requis pour qu'une application fonctionne. |
| SVC-06 | Messagerie instantanée interne (texte, fichiers, groupes) entre comptes de l'écosystème, hébergée par la centrale (`ADR-28`). Aucune passerelle vers les réseaux de messagerie mondiaux par défaut (`INV-02`). Le chiffrement de bout en bout est proposé ; la rétention est paramétrable par organisation. |
| SVC-07 | Courriel **interne** entre comptes de l'écosystème (`ADR-28`) : aucune boîte n'est ouverte sur l'Internet public tant que la décision D7 n'est pas levée. La levée suppose adresse IP de réputation propre, SPF, DKIM, DMARC et un résultat favorable de `JUR-06`. |
| SVC-08 | Appels audio et vidéo entre comptes, par WebRTC ; les relais STUN et TURN (`ADR-29`) tournent sur des nœuds de la centrale ; leurs ports figurent au §5.4. Aucun enregistrement par défaut ; débit plafonné par appel (`PRF-04`). |
| SVC-09 | Notifications mobiles sans service de l'éditeur du système : serveur `ntfy` compatible UnifiedPush (`ADR-30`) pour les appareils Android qui le permettent ; Web Push reste le repli multiplateforme. |
| SVC-10 | Passerelle SMS : deux modems GSM possédés, avec cartes SIM d'opérateurs distincts, sur le socle de site (`AUT-01`). Usage limité aux alertes d'exploitation et, sur demande d'une application, aux codes à usage unique ; quota mensuel affiché, coût imputé (`FIN-02`). |

### 18.3 Sorties vers l'extérieur et garanties de service

| ID | Exigence |
|---|---|
| SVC-11 | Proxy de sortie : une application qui déclare un domaine extérieur dans son manifeste (webhooks, paiement, courriel externe) l'atteint **uniquement** par le proxy de sortie de la région. Il applique une liste d'autorisation, journalise la destination et le volume, et refuse tout autre domaine (`APP-12`). La demande est approuvée par un opérateur. |
| SVC-12 | Chaque service du présent chapitre est une application de l'écosystème : classe de service Argent au minimum, sauvegarde quotidienne (`BAK-01`), supervision (`OBS-01`), quotas et isolement. Sa défaillance ne doit empêcher ni l'accès aux autres sites ni l'administration. |
| SVC-13 | Un service transverse n'est activé dans une région qu'après réussite de ses tests (§26.1) ; il peut être désactivé sans effet sur les sites des locataires. |

## 19. Autonomie opérationnelle

L'autonomie est la capacité de la centrale à démarrer, se réparer, se reconstruire et se mettre à jour **sans Internet et sans présence humaine immédiate**, dans les cibles du §3.2. Elle repose sur un petit ensemble de machines qui ne dépendent d'aucun service de la grappe.

### 19.1 Socle de site

```text
Site
├─ Socle (rôle `bas`, 2 machines, hors grappe)
│    NTP/GNSS · DNS et DHCP internes · Tang (déverrouillage) · miroirs · bastion WireGuard
│    · modems SMS · console de secours hors bande
└─ Grappe (rôles ctl, wrk, sto, db, gw)
     démarre après le socle, jamais l'inverse
```

| ID | Exigence |
|---|---|
| AUT-01 | Chaque site DOIT compter **deux machines de socle** (rôle `bas`, §7.1), hors grappe, sur des alimentations distinctes, portant : source de temps (`INF-08`), DNS et DHCP internes (`INF-12`), serveur de déverrouillage Tang (`AUT-04`), miroirs internes (`OBS-07`), bastion d'administration (`INF-06`), modems SMS (`SVC-10`) et console de secours. |
| AUT-02 | Le socle NE DOIT dépendre d'aucun service de la grappe. Le graphe de dépendances de démarrage est documenté, sans cycle, et vérifié par un test automatisé (`TST-31`). |
| AUT-03 | Une console de secours hors bande (écran, clavier et accès série ou IPMI isolé) DOIT permettre de piloter les nœuds lorsque le réseau de gestion est perdu. |

### 19.2 Démarrage à froid

Après une coupure totale, l'ordre est imposé : énergie → réseau → socle → déverrouillage des disques → etcd → bases → stockage objet → plan de contrôle → passerelles → applications par classe (Or, Argent, Bronze, Statique).

| ID | Exigence |
|---|---|
| AUT-04 | Les disques (`SEC-03`) se déverrouillent automatiquement sans mot de passe saisi : clé liée au module de plateforme de confiance (TPM 2.0) **et** serveur Tang du socle, combinés par partage de secret avec un seuil de 2 sur n (`ADR-25`). Un nœud volé seul, ou un disque emporté, ne s'ouvre pas. |
| AUT-05 | Repli : si le socle est perdu, une passphrase fractionnée par partage de Shamir (3 parts sur 5, `CNT-02`) déverrouille manuellement un nœud. La procédure est écrite et exercée. |
| AUT-06 | Le démarrage est étalé (délai par nœud) pour éviter l'appel de courant simultané, et conditionné à l'état de l'énergie : aucune charge non prioritaire ne démarre sous le seuil d'`INF-10`. |
| AUT-07 | Cibles : 95 % des applications en service ≤ 30 min après le retour de l'énergie, toutes ≤ 60 min, sans action manuelle au-delà de la mise sous tension (`CLU-20`, `TST-32`). |

### 19.3 Réparation et mise à l'échelle automatiques

```text
détecter ─► qualifier ─► agir (action autorisée) ─► vérifier ─► escalader si échec
   │                                                     │
   └────────── journal d'audit (ADM-06) ◄────────────────┘
```

| ID | Exigence |
|---|---|
| AUT-08 | Une boucle de remédiation exécute des **actions autorisées** par liste fermée : redémarrer une instance, replacer sur un autre nœud, cordonner un nœud, redémarrer un service système, renouveler un certificat, relancer une tâche. Toute autre action exige un humain. |
| AUT-09 | Garde-fous : au plus 3 tentatives par ressource puis pause de 10 min ; **aucune suppression de données ni de volume** n'est jamais automatique ; disjoncteur global : si plus de 20 % des ressources d'une région sont touchées en 10 min, les actions automatiques sont gelées et une alerte critique est émise (`OBS-02`). |
| AUT-10 | Mise à l'échelle automatique des applications (nombre d'instances) dans les limites de leurs quotas et de la capacité de réserve (`CLU-17`) ; jamais au-delà ; les classes supérieures priment (`CLU-11`). |
| AUT-11 | Le remplacement préventif d'un composant usé (`INF-15`) ouvre automatiquement un ticket de maintenance avec la date limite, la pièce de rechange (`INF-04`) et la procédure. |
| AUT-12 | Toute action automatique est journalisée (`ADM-06`) et visible dans le panneau (§11.2). |

### 19.4 Reconstruction, mises à jour et amorçage sans Internet

| ID | Exigence |
|---|---|
| AUT-13 | **Lot de reconstruction signé** : image système, images de conteneurs, miroirs de paquets, `versions.lock`, outils d'installation et procédure, tenus sur supports déconnectés. Il permet de reconstruire une région sur machines vierges sans Internet (`OBS-08`, `TST-33`). Il est régénéré à chaque version et vérifié par signature. |
| AUT-14 | **Mise à jour hors ligne** : un lot signé est importé par le bastion ; ses signatures sont vérifiées ; l'application est progressive, un domaine de panne à la fois, avec retour arrière (`CLU-06`). Aucune mise à jour n'est tirée d'Internet sans passer par les miroirs. |
| AUT-15 | **Horloge** : en cas de perte simultanée du GNSS et du temps de la grappe, la dérive est bornée, une alerte est émise et les certificats à courte durée sont renouvelés avant l'écart critique. |
| AUT-16 | **Domaines d'amorçage multiples** : au moins deux domaines publics, chez deux bureaux d'enregistrement et sous deux extensions différentes, renouvelés sur plusieurs années, avec alerte à 90 jours (`CLI-21`, `PKI-11`). |
| AUT-17 | La centrale DOIT fonctionner **72 h au moins sans intervention humaine** en l'absence de pannes multiples (§3.2, `TST-38`) ; au-delà, l'escalade vers les administrateurs formés est automatique (`CNT-01`). |

## 20. Exploitation, économie et continuité

### 20.1 Continuité organisationnelle

| ID | Exigence |
|---|---|
| CNT-01 | **Au moins deux administrateurs** formés aux procédures critiques (démarrage à froid, restauration, remplacement de nœud, rotation de clé, réponse à incident). La formation est chronométrée et validée par un exercice (`TST-48`). |
| CNT-02 | Les secrets maîtres (racine de certification, mots de passe de sauvegarde, passphrase du `AUT-05`) sont répartis par **partage de Shamir 3 sur 5** entre détenteurs désignés dans au moins deux lieux. La liste des détenteurs est tenue à jour ; un départ déclenche le renouvellement (`SEC-07`). |
| CNT-03 | Une **procédure d'indisponibilité du MOA** nomme un dépositaire, décrit l'accès d'urgence aux parts et les décisions autorisées pendant l'absence ; elle est consignée chez un tiers de confiance. |
| CNT-04 | Un exercice annuel simule l'absence du MOA et de l'administrateur principal ; ses constats alimentent le registre des risques (`RSK-06`). |

### 20.2 Support, abus et incidents

| ID | Exigence |
|---|---|
| EXP-01 | Canal de support pour les locataires (portail et messagerie interne) avec niveaux et délais : accusé sous 4 h ouvrées, prise en charge d'un incident critique sous 4 h, toute heure. Les délais sont mesurés (`OBS-05`). |
| EXP-02 | Signalement d'abus accessible publiquement : formulaire sans compte, accusé sous 24 h, qualification, **retrait provisoire motivé**, avertissement du locataire, voie de recours, conservation des preuves (`JUR-02`). |
| EXP-03 | Contenu manifestement illicite et grave : retrait immédiat, conservation sécurisée des preuves et transmission aux autorités selon le droit applicable (`JUR-10`). |
| EXP-04 | Les fichiers téléversés sont analysés par un antivirus (`SEC-13`) ; les envois et la messagerie ont des limites de débit contre le spam et l'abus (`PKI-08`). |

### 20.3 Économie et facturation

| ID | Exigence |
|---|---|
| FIN-01 | Plans tarifaires par classe de service (§8.5) et par ressource (processeur, mémoire, stockage, trafic, sauvegardes), modifiables et versionnés. |
| FIN-02 | La mesure (`ADM-09`) produit chaque mois, par locataire, un relevé d'usage puis une **facture numérotée sans trou**, avec taxes configurables (à valider par `JUR-03`) ; conservation selon le droit applicable. |
| FIN-03 | Suspension graduée en cas d'impayé : rappels, préavis, limitation, suspension (`ADM-08`), jamais de suppression avant le délai contractuel (`JUR-07`). |
| FIN-04 | Les paiements sont enregistrés manuellement (virement, paiement mobile) ; un connecteur vers un prestataire est **optionnel** et passe par le proxy de sortie (`SVC-11`) ; la facturation fonctionne sans Internet. |
| FIN-05 | Un **modèle de coûts** publié (énergie, amortissement du matériel, liaisons, personnel, pièces, audits) calcule le coût par locataire et le seuil de rentabilité ; il est mis à jour et comparé aux factures chaque mois (`OBS-05`, `TST-46`). |
| FIN-06 | Export comptable (CSV) et rapport mensuel de rentabilité pour le MOA. |

### 20.4 Changements, environnements et capacité

| ID | Exigence |
|---|---|
| EXP-05 | **Pré-production** : une mini-grappe de trois machines, ou à défaut trois machines virtuelles, reproduit la production ; tout changement y passe avant de toucher la production (`TST-39`). |
| EXP-06 | Gestion des changements : demande, évaluation du risque, plan de retour arrière, fenêtre, approbation humaine (`ENG-10`) et journal. Aucun changement non urgent pendant une période de gel déclarée. |
| EXP-07 | Gestion de capacité : revue trimestrielle ; achat déclenché lorsque l'occupation dépasse 70 % de la capacité après perte du plus grand domaine de panne (`CLU-17`) ; les délais de livraison du matériel sont intégrés au calendrier. |
| EXP-08 | Fin de vie du matériel : effacement cryptographique, mise à jour de l'inventaire et du registre de propriété (`INF-03`, `JUR-09`). |
| EXP-09 | Les guides d'intervention (`OBS-06`) sont testés lors de chaque exercice ; un guide non testé depuis 12 mois est déclaré obsolète. |

## 21. Gouvernance, droit et protection des personnes

| ID | Exigence |
|---|---|
| JUR-01 | Publier une charte de nommage : attribution, durée, noms réservés, litiges de marques, voies de recours et délais. |
| JUR-02 | Publier des conditions d'usage : contenus interdits, protection des mineurs, signalement d'abus, retrait motivé, suspension et conservation des preuves. |
| JUR-03 | Avant toute donnée personnelle réelle, faire qualifier par un juriste les obligations découlant du Code du numérique béninois (loi n° 2017-20 du 20 avril 2018, révisée par la loi n° 2020-35 du 6 janvier 2021), notamment le Livre V, la sécurité des données et les formalités auprès de l'APDP. |
| JUR-04 | Les données de santé et autres données sensibles ne sont admises qu'après ces formalités, avec grappe dédiée, journalisation des accès et chiffrement renforcé. |
| JUR-05 | Chaque région déclare son pays ; les règles de localisation et de transfert sont appliquées par locataire avant toute copie inter-régions ou sauvegarde distante. |
| JUR-06 | Faire vérifier les autorisations éventuellement requises pour l'activité d'hébergement et l'exploitation de liaisons, dans chaque pays. |
| JUR-07 | Fournir contrat d'hébergement, engagement de service cohérent avec §8.5, politique de confidentialité, export des données et procédure de fin de contrat. |
| JUR-08 | Vérifier les licences : plusieurs composants sont sous AGPL ou autres licences à obligations ; tenir le registre et publier les sources lorsque la licence l'exige. |
| JUR-09 | Tenir un registre de propriété des machines et supports, preuve de `INV-01`. |
| JUR-10 | Définir avec un juriste la procédure de transmission aux autorités et de conservation des preuves pour les contenus illicites graves (`EXP-03`), dans chaque pays où une région est exploitée. |
| JUR-11 | Faire vérifier dans chaque pays visé la licéité des transports chiffrés de repli (`CLI-28`), de l'installation administrée (`CLI-26`) et des liaisons sans fil employées ; la centrale n'emploie aucune technique destinée à échapper à une mesure légale de filtrage. |
| JUR-12 | Qualifier juridiquement la facturation (taxes, mentions, conservation, émission de documents numérotés) et le courriel interne avant leur ouverture aux locataires. |

Une revue de cette section par un professionnel du droit est obligatoire ; le présent document ne constitue pas un avis juridique.

## 22. Performance et capacité

### 22.1 Paliers de validation

| Palier | Contenu | Conditions de réussite |
|---|---|---|
| PRF-01 Socle | 20 applications actives, 100 utilisateurs simultanés par application légère, 1 000 comptes par application, 50 Go de médias, sauvegarde quotidienne de toutes | Objectifs ci-dessous pendant 4 h |
| PRF-02 Grappe | 200 applications, perte d'un nœud en charge | Objectifs et RTO respectés |
| PRF-03 Parc | 1 000 sites (mélange réel de classes) sur matériel dimensionné ou simulation documentée | Capacité, DNS, passerelles et plan de contrôle mesurés ; aucune extrapolation présentée comme preuve |

### 22.2 Objectifs mesurés en charge

| Mesure | Cible |
|---|---|
| Application de référence légère, réponse au 95e centile côté passerelle | ≤ 500 ms |
| Erreurs sous charge nominale | < 0,5 % |
| API d'administration, 95e centile (hors tâches longues) | ≤ 400 ms |
| Résolution DNS par le service, 95e centile hors latence réseau | ≤ 20 ms |
| Surcoût du client sur les noms hors écosystème | Nul : aucune requête traitée |
| Création d'application | ≤ 5 min |
| Restauration d'une application de 10 Go | ≤ 1 h sur le réseau de référence |

L'application légère de référence, son scénario, le jeu de données et le matériel DOIVENT être définis au lot 0 ; sans eux « 100 utilisateurs simultanés » n'est pas vérifiable.

### 22.3 Bande passante

```text
B = utilisateurs simultanés × débit moyen par utilisateur
Pages légères : 1 Mo toutes les 30 s ≈ 0,27 Mbit/s
  20 applications × 100 utilisateurs ≈ 533 Mbit/s sortants (pire cas simultané)
Vidéo : 100 spectateurs × 2,5 Mbit/s = 250 Mbit/s
```

`PRF-04` — La capacité montante réelle de chaque région est mesurée, affichée et prise en compte à la création d'une application. La mémoire ne dimensionne pas seule la centrale : la liaison peut être la première limite pour les accès par Internet.

- `PRF-05` — Les services de l'écosystème (§18) sont validés sous charge avec leur capacité cible : 1 000 comptes actifs, 50 conversations simultanées, 10 appels simultanés par nœud relais ; le coût en mémoire et en liaison est mesuré avant ouverture.
- `PRF-06` — La mise à l'échelle automatique (`AUT-10`) réagit en moins de 2 minutes à une hausse de charge de l'application de référence ; le démarrage à froid tient `AUT-07` à pleine capacité.

## 23. Ingénierie pour une réalisation par Claude Code

### 23.1 Organisation du dépôt

```text
souverainnet/
├── CLAUDE.md                 consignes courtes (annexe C)
├── versions.lock             versions et empreintes figées
├── docs/{tdr,adr,runbooks,guides}/
├── contracts/                openapi.yaml, souverain.schema.json, événements
├── apps/{api,web,activation}/
├── workers/                  réconciliateurs et tâches
├── agent-node/  client-desktop/  client-android/
├── infra/{bootstrap,k3s,platform,gateway,dns,pki,backup,monitoring}/
├── templates/                modèles et applications d'exemple
├── lab/                      machines virtuelles et injection de pannes
└── tests/{e2e,cluster,security,load,acceptance}/
```

### 23.2 Règles de développement

| ID | Exigence |
|---|---|
| ENG-02 | Contrats avant code : API, schémas, événements, machines à états. |
| ENG-03 | Un lot est découpé en tickets autonomes : objectif, exigences citées, fichiers concernés, tests attendus, critère de fin. Une session de travail traite un ticket. |
| ENG-04 | Cycle imposé : lire, proposer un plan, écrire le test, coder, exécuter les vérifications, montrer la preuve, soumettre à relecture. |
| ENG-05 | Une exigence est « faite » seulement si le test qui la cite passe en intégration continue. La matrice exigence → test est générée et publiée. |
| ENG-06 | Portes obligatoires : formatage, analyse statique, types, tests unitaires (≥ 80 % de branches sur les règles métier), tests d'intégration avec services réels éphémères, tests de bout en bout, sécurité, construction reproductible. |
| ENG-07 | Aucune simulation à la place d'une preuve de résilience : quorum, bascule, restauration et non-perturbation se testent sur machines virtuelles ou réelles. |
| ENG-08 | Infrastructure entièrement décrite en code ; installation d'une région depuis des machines vierges par une procédure rejouable. |
| ENG-09 | Migrations de base versionnées, rejouables sur copie, compatibles pendant une mise à jour progressive. |
| ENG-10 | Aucun secret réel dans le dépôt, les consignes ou les sessions ; Claude Code n'a **aucun accès direct à la production**, qui n'est modifiée que par une chaîne approuvée par un humain. |
| ENG-11 | Toute ambiguïté ou contradiction est signalée au MOA et tranchée par écrit ; elle n'est pas résolue silencieusement. |
| ENG-12 | Documentation livrée avec le code de chaque lot. |
| ENG-13 | Le lot de reconstruction (`AUT-13`) est produit par la chaîne de construction à chaque version et testé sur banc vierge avant publication. |
| ENG-14 | Les actions de remédiation (`AUT-08`) sont déclarées dans une liste fermée versionnée ; toute nouvelle action exige un ADR (`ENG-01`) et un test d'injection de panne. |
| ENG-15 | Les composants nouveaux du §6.3 (ADR-25 à ADR-36) sont validés par un prototype au lot 0 avant d'être retenus ; un échec entraîne un ADR de remplacement et non une dérogation silencieuse. |

La chaîne de développement avec Claude Code constitue une dépendance de **réalisation**, non d'**exécution** : la plateforme livrée DOIT être constructible, exploitable et maintenable sans elle (`INV-01`, `OBS-07`).

### 23.3 Responsabilités

| Travail | Claude Code | Humain |
|---|---|---|
| Code, tests, scripts, documentation | Produit et vérifie | Relit et accepte |
| Banc d'essai virtuel | Configure et exécute | Fournit l'hôte |
| Matériel, câblage, énergie | Prépare listes et procédures | Achète, installe, mesure |
| Adresses publiques, opérateurs, domaine d'amorçage | Documente | Contracte |
| Clés maîtresses et cérémonie | Écrit la procédure | Exécute et conserve seul |
| Comptes des magasins et signature | Automatise | Ouvre, paie, détient les clés |
| Droit, données personnelles | Signale les besoins | Juriste et MOA décident |
| Audit de sécurité indépendant | Corrige | Auditeur tiers |
| Mise en production | Prépare le changement | Approuve et déclenche |

## 24. Plan de réalisation

Le calendrier de quatre jours de la V1 est remplacé : il peut couvrir une démonstration, pas la recette des exigences ci-dessus. Les durées suivantes sont une **estimation de planification**, pour environ trois personnes assistées par Claude Code ; elles seront révisées après le lot 0 et ne constituent pas un engagement.

| Lot | Contenu | Durée indicative | Sortie exigée |
|---|---|---|---|
| L0 Cadrage et preuves | Décisions D1 à D14, `DNS-02` (extensions alignées comprises), contrats, banc P0, prototypes Android et de blocage de noms, contraintes de noms, bascule de base, devis de la nomenclature (annexe H), validation de ADR-25 à ADR-36 | 4 à 5 sem. | ADR signés, prototypes concluants, TST-26, TST-42 |
| L1 Socle | Authentification, clients, modèle de données, API, tableau de bord, k3s 3 nœuds, pare-feu, socle de site, plan d'adressage | 6 à 8 sem. | TST-01, TST-19, TST-31 |
| L2 Hébergement | Moteur de déploiement, bases, objets, volumes, modèles, DNS, PKI, Caddy, pare-feu applicatif, admission, pré-production | 8 à 10 sem. | TST-02 à TST-06, TST-17, TST-18 (navigateurs de bureau), TST-39, TST-45 |
| L3 Résilience et autonomie | Réplications, sauvegardes, restauration, supervision, énergie, extension de grappe, démarrage à froid, remédiation, reconstruction et mise à jour hors ligne | 8 à 10 sem. | TST-10 à TST-12, TST-15, TST-16, TST-20 à TST-23, TST-32 à TST-38 |
| L4 Accès | Page d'activation, échelle N0 à N4, clients Windows, Linux, Android, hors connexion, îlot local ; Internet et réseau local | 8 à 12 sem. | TST-07 à TST-09, TST-13, TST-14, TST-18 (toutes plateformes), TST-24, TST-25, TST-40, TST-41, TST-43, TST-44 |
| L5 Services et économie | Annuaire, identité, messagerie, appels, notifications, SMS, proxy de sortie, facturation, support et abus | 6 à 8 sem. | TST-46, TST-47 |
| L6 Durcissement | Charge, audit tiers, exercices de reprise, de relève et d'absence du MOA, documentation, pilote | 4 à 6 sem. | TST-29 (PRF-01 à PRF-02, PRF-05, PRF-06), TST-30, TST-48, TST-49 |
| L7 Multi-régions | Seconde région, réplication, bascule, PRF-03 | 6 à 8 sem. | TST-27, TST-28 |

- La V2.1 en une région correspond à L0–L6, soit 44 à 59 semaines, environ **10 à 14 mois** (la V2.0 estimait 8 à 11 mois sans les compléments d'autonomie, de services et d'économie) ; L7 suit lorsque le second site de production existe.
- Les lots s'enchaînent par portes : aucun lot n'est clos avec un test bloquant en échec.
- Une démonstration intermédiaire est livrée à la fin de L2 : un client, un site, son nom, sa base, son certificat et une restauration.

**Évolutions ultérieures**, hors engagement : application mobile complète, extensions pour d'autres navigateurs, préinstallation avec des fabricants, candidature à une extension publique, activité de bureau d'enregistrement accrédité, extension du réseau à d'autres pays africains. Aucune ne peut déroger à `INV-01` ni `INV-02`.

## 25. Risques et décisions

### 25.1 Registre des risques

| ID | Risque | P / I | Réduction |
|---|---|---|---|
| RSK-01 | Collision d'une extension avec le DNS mondial | M / Élevé | `DNS-01`, `DNS-02` |
| RSK-02 | Refus des utilisateurs d'installer une autorité de certification | Élevé / Élevé | Transparence, contraintes de noms, application mobile autonome |
| RSK-03 | CGNAT ou absence d'adresse fixe | Élevé / Élevé | H1 vérifiée avant achat |
| RSK-04 | Bande passante insuffisante | Élevé / Élevé | `PRF-04`, régions proches des usagers, cache dans les passerelles possédées |
| RSK-05 | Coût matériel et énergétique | Élevé / Élevé | Paliers P1 → P3, mesures avant extension |
| RSK-06 | Compétence concentrée sur une seule personne | Élevé / Élevé | Guides, second opérateur formé, clés à deux détenteurs |
| RSK-07 | Complexité de la grappe | M / Élevé | Un outil par fonction, exercices, automatisation |
| RSK-08 | Évolution d'un composant libre (licence, abandon) | M / Moyen | Interfaces standard (S3, SQL, ACME, OCI), ADR de sortie |
| RSK-09 | Changements des systèmes mobiles et navigateurs | Élevé / Élevé | Matrice de tests continue, veille, canaux de mise à jour |
| RSK-10 | Perte des clés | Faible / Critique | Coffres, copies scellées, exercices |
| RSK-11 | Déni de service volumétrique | M / Élevé | Accord avec opérateurs, filtrage, accès local préservé |
| RSK-12 | Abus de la plateforme par un hébergé | M / Élevé | `JUR-02`, quotas, suspension |
| RSK-13 | Non-conformité sur données sensibles | M / Critique | `JUR-03`, `JUR-04` |
| RSK-14 | Code généré insuffisamment relu | M / Élevé | `ENG-05` à `ENG-07`, relecture humaine, audit |
| RSK-15 | Estimation optimiste | Élevé / Moyen | Révision à chaque porte, périmètre priorisé |
| RSK-16 | Hameçonnage par confusion avec `.com`, `.net`, `.org` (extensions alignées) | Élevé / Élevé | `DNS-17` à `DNS-19`, bandeau, signalement sous 24 h |
| RSK-17 | Blocage local ou national de l'accès aux passerelles ou à nos résolveurs | Élevé / Élevé | `CLI-21`, `CLI-28`, `AUT-16`, îlots (§14.8) ; aucune garantie absolue |
| RSK-18 | Évolution de la vérification des développeurs Android (délais, règles) | Élevé / Moyen | `CLI-27`, niveau N0 de référence, veille |
| RSK-19 | Surchauffe ou panne de climatisation | M / Élevé | `INF-13`, `INF-18`, `OBS-09`, arrêt gracieux |
| RSK-20 | Perte simultanée des deux machines de socle | Faible / Élevé | Deux alimentations, `AUT-05`, console de secours |
| RSK-21 | Remédiation automatique déclenchant une tempête d'actions | M / Élevé | `AUT-09`, liste fermée, aucune suppression automatique |
| RSK-22 | Perte ou indisponibilité des détenteurs de parts de Shamir | Faible / Critique | `CNT-02` à `CNT-04`, exercices |
| RSK-23 | Messagerie interne utilisée pour des abus ou des contenus illicites | M / Élevé | `EXP-02`, `EXP-03`, `JUR-10`, rétention paramétrable |
| RSK-24 | Seuil de rentabilité non atteint, coûts d'énergie sous-estimés | Élevé / Élevé | `FIN-05`, revue mensuelle, paliers P1 → P3 |
| RSK-25 | Composants nouveaux (ADR-25 à ADR-36) non éprouvés en conditions réelles | M / Moyen | `ENG-15`, prototypes au lot 0, versions figées |

### 25.2 Interdictions permanentes

Aucune évolution, option ou urgence d'exploitation ne peut déroger aux invariants `INV-01` à `INV-03` ni aux règles `CLI-06`, `CLI-07`, `CLI-09`, `CLI-13` et `PKI-01`, hors levée écrite de `CLI-09` prévue au §14.3.

### 25.3 Décisions attendues du MOA au lot 0

| N° | Décision | Proposition |
|---|---|---|
| D1 | Extensions définitives | Garder `.bni` seulement si `DNS-02` est favorable |
| D2 | Domaine public d'amorçage | Un domaine détenu en propre, renouvellement pluriannuel |
| D3 | Android | Accès par passerelle (`CLI-18`) en référence ; ADR-24 : application navigateur intégrée en option ; vérification développeur (`ADR-23`) |
| D4 | Profil initial et budget | P1 avec trajectoire P2 |
| D5 | Sites physiques | Région mère + site de sauvegarde distinct |
| D6 | Passerelle sans installation | **Activée par défaut** (`INV-09`, `CLI-18`), décidée le 28 novembre 2026 |
| D7 | Envoi de courriels vers l'extérieur | Différé |
| D8 | Données de santé | Interdites jusqu'à `JUR-04` |
| D9 | Installation silencieuse du client | **Refusée** pour les visiteurs (`CLI-19`) ; permise seulement pour une flotte administrée (`CLI-26`) |
| D10 | Messagerie interne | Incluse (`SVC-06`, `SVC-07`) ; ouverture vers l'extérieur différée (D7) |
| D11 | Facturation | Incluse (§20.3) ; encaissement en ligne optionnel (`FIN-04`) |
| D12 | Extensions alignées | `.come`, `.nete`, `.orga` après `DNS-02` ; garde-fous `DNS-18` et `DNS-19` obligatoires |
| D13 | Groupe électrogène | Recommandé dès P2 (`INF-14`), sous réserve du budget |
| D14 | Niveau hors connexion par défaut | `aucun` ; chaque locataire choisit L, A ou N (`CLI-30`) |

## 26. Recette et livrables

### 26.1 Tests d'acceptation

Tous les tests sont reproductibles, datés, et conservent leurs preuves. « V1 n » renvoie au critère n de la première version.

| Test | Procédure et résultat attendu | Couvre |
|---|---|---|
| TST-01 | Créer, modifier, suspendre un client ; droits cloisonnés | V1 1 ; ADM-01, ADM-08 |
| TST-02 | Créer une application par le formulaire ; accessible en ≤ 5 min | V1 2 ; APP-01 |
| TST-03 | Le nom est attribué automatiquement ; double réservation concurrente refusée | V1 3 ; DNS-03, DNS-06 |
| TST-04 | Base isolée : le rôle d'une application ne lit aucune autre base | V1 4 ; DAT-01 |
| TST-05 | Conteneur déployé et cloisonné ; tentatives réseau et privilèges refusées | V1 5 ; APP-11 à APP-15 |
| TST-06 | Site accessible par son nom souverain en HTTPS valide | V1 6 ; PKI-03 |
| TST-07 | Appareil vierge : lien, message exact, Oui, confirmations documentées, site ouvert | V1 7 ; CLI-01 à CLI-05 |
| TST-08 | Après activation, trois autres sites s'ouvrent sans action | V1 8 ; CLI-04 |
| TST-09 | Capture réseau : aucune requête classique vers l'écosystème ; services classiques accessibles ; latence inchangée à l'incertitude de mesure | V1 9 ; INV-02, CLI-06, CLI-07 |
| TST-10 | Sauvegardes quotidiennes produites pour toutes les applications | V1 10 ; BAK-01 |
| TST-11 | Restaurer application, base seule, puis instant donné ; contrôle des données | V1 11 ; BAK-02, BAK-03 |
| TST-12 | Tableau de bord complet, valeurs recoupées avec les sources | V1 12 ; §11.2 |
| TST-13 | Internet coupé : sites servis et administrés sur le réseau local, redémarrage compris | V1 13 ; INV-08, OBS-07 |
| TST-14 | Désactivation puis suppression du client : état antérieur restauré ; autres applications et VPN non perturbés | V1 14 ; CLI-10, CLI-16 |
| TST-15 | Ajouter un nœud en charge : aucune coupure, ≤ 30 min | CLU-04 à CLU-06 |
| TST-16 | Arrêt brutal d'un nœud quelconque sous écritures : aucune écriture confirmée perdue, RTO par classe | INV-04, CLU-12, DAT-03 |
| TST-17 | Cycle complet d'un nom avec horloge simulée ; règles des enregistrements | DNS-04 à DNS-09 |
| TST-18 | Certificat hors extensions refusé sur chaque plateforme et navigateur | PKI-01, PKI-02 |
| TST-19 | Authentification : 2FA, récupération, verrouillage, sessions, audit | ADM-02 à ADM-06 |
| TST-20 | Perte de deux répliques d'une base : écritures suspendues, aucune divergence, reprise | DAT-03 |
| TST-21 | Identités de la grappe compromises : impossible de détruire les instantanés distants | BAK-05 |
| TST-22 | Reconstruire un site perdu sur machines vierges dans le RTO | BAK-06, ENG-08 |
| TST-23 | Injection d'anomalies : alertes affichées et envoyées hors bande ; coupure d'énergie ordonnée ; défaillance de la climatisation | OBS-01 à OBS-03, OBS-09, INF-10, INF-13 |
| TST-24 | Client altéré, ancien ou révoqué refusé ; rotation de la clé de configuration | CLI-11, CLI-12 |
| TST-25 | Accès par Internet depuis deux opérateurs ; perte d'une passerelle transparente après le délai DNS | DNS-13, PKI-09 |
| TST-26 | Vérification documentée des extensions et prototypes concluants | DNS-02, D3 |
| TST-27 | Région isolée : service maintenu, certificats renouvelés, créations de noms refusées, resynchronisation sans conflit | CLU-02, CLU-03, PKI-10 |
| TST-28 | Bascule d'une application Or vers la seconde région dans le RPO et le RTO | §16.3 |
| TST-29 | Charge PRF-01 puis PRF-02 | §22 |
| TST-30 | Audit tiers sans faille critique ou élevée ouverte ; inventaire de propriété complet | SEC-08, INV-01 |
| TST-31 | Le graphe de dépendances de démarrage est sans cycle ; le socle seul démarre grappe éteinte | AUT-01 à AUT-03 |
| TST-32 | Coupure totale simulée : 95 % des applications en ≤ 30 min, toutes en ≤ 60 min, sans action manuelle | AUT-04 à AUT-07, CLU-20 |
| TST-33 | Région reconstruite sur machines vierges avec le lot signé, sans Internet, en ≤ 24 h | AUT-13, OBS-08 |
| TST-34 | Injection de pannes : seules les actions de la liste fermée s'exécutent ; 3 tentatives puis pause ; disjoncteur à 20 % ; aucune suppression de données | AUT-08, AUT-09, AUT-12 |
| TST-35 | Mise à l'échelle automatique sous charge, dans les quotas et la réserve | AUT-10, PRF-06 |
| TST-36 | Perte du quorum du plan de contrôle : reconstruction depuis la sauvegarde, lecture seule puis écriture | CLU-22 |
| TST-37 | Mise à jour hors ligne : lot signé appliqué, lot altéré refusé, retour arrière | AUT-14, CLU-06 |
| TST-38 | 72 h de fonctionnement sans intervention humaine, avec perte du GNSS | AUT-15, AUT-17 |
| TST-39 | Un changement passe par la pré-production et le retour arrière est démontré | EXP-05, EXP-06 |
| TST-40 | Appareil vierge : site ouvert au niveau N0 sans installation ; niveaux N1 à N4 ; installation dissimulée refusée ; désinstallation complète | CLI-18, CLI-19, CLI-25, CLI-26, CLI-29, INV-03 |
| TST-41 | Résolveur local qui bloque les noms hors racine ICANN : le site reste atteint par la chaîne de repli | CLI-21, CLI-28 |
| TST-42 | Prototype Android : liens, vérification du développeur, application navigateur, mesure de l'attente | CLI-20, CLI-27, ADR-24 |
| TST-43 | Hors connexion par site, niveaux L, A et N : cache, file d'écritures, synchronisation, visibilité de l'état | CLI-22 à CLI-24, CLI-30 |
| TST-44 | Réseau mondial coupé 30 jours : navigation sur l'îlot, écritures synchronisées au retour | CLI-31 à CLI-34, INV-08 |
| TST-45 | Extensions alignées : étiquette de marque refusée, bandeau présent, aucun certificat public, aucune collision | DNS-17 à DNS-19, DNS-02 |
| TST-46 | Services : annuaire, identité, messagerie, courriel interne, appel, notification, SMS, proxy de sortie | SVC-01 à SVC-13 |
| TST-47 | Facturation : mesure, facture sans trou, relance, suspension graduée, modèle de coûts comparé aux factures | FIN-01 à FIN-06 |
| TST-48 | Un second administrateur exécute démarrage à froid et restauration ; les parts de Shamir reconstituent un secret ; exercice d'absence du MOA | CNT-01 à CNT-04, AUT-05, SEC-14 |
| TST-49 | Pare-feu applicatif, admission d'une image non signée refusée, détection d'exécution, antivirus, traitement d'un abus | SEC-10 à SEC-13, EXP-02 à EXP-04 |

### 26.2 Conditions de réception

La réception V2.1 exige : TST-01 à TST-26 et TST-29 à TST-49 réussis (TST-29 couvre PRF-01, PRF-02, PRF-05 et PRF-06) ; aucune exigence DOIT sans preuve ni dérogation signée ; installation rejouée par une personne qui ne l'a pas développée ; restauration réalisée par l'exploitant. TST-27 et TST-28 conditionnent le lot multi-régions.

### 26.3 Livrables

1. Code source complet avec historique et licences.
2. Contrats d'API, schémas et ADR.
3. Documentation d'installation, d'utilisation (administrateur et locataire) et d'exploitation.
4. Guide de déploiement et d'extension (nœud, région).
5. Infrastructure en code ; fichier Docker Compose **de développement** ; manifestes de production.
6. Configuration et générateur Caddy ; configuration DNS et PKI.
7. Scripts d'installation, de sauvegarde et de restauration.
8. Application d'administration et portail ; agent de nœud.
9. Clients d'accès signés et page d'activation.
10. Quatre modèles de sites, modèles techniques et applications d'exemple.
11. Jeux de tests, banc d'essai, rapports de charge, de reprise et de sécurité.
12. Inventaire logiciel (SBOM), registre des dépendances et des clés (sans les secrets).
13. Guides d'intervention et dossier de transfert de compétences.
14. Lot de reconstruction signé, lot de mise à jour hors ligne et procédures de démarrage à froid.
15. Services de l'écosystème, facturation, modèle de coûts et guide de support.
16. Nomenclature d'achat chiffrée par devis (annexe H) et plan d'adressage.
17. Procédures de continuité : parts de Shamir, indisponibilité du MOA, exercices.

## Annexe A — Manifeste d'application `souverain.yaml`

```yaml
apiVersion: souverain/v1
kind: Application
metadata:
  name: boutiquekarim
  organization: boutique-karim
spec:
  domain: boutiquekarim.bni
  template: web-avec-base
  class: argent                 # statique | bronze | argent | or
  region: mere
  image: registre.interne/boutique-karim/web@sha256:<empreinte>
  port: 8080
  resources:
    requests: { cpu: "250m", memory: "512Mi" }
    limits:   { cpu: "1",    memory: "1Gi" }
  services:
    database: { engine: postgresql, quota: 5Gi }
    objects:  { quota: 10Gi, maxFileSize: 512Mi }
    cache:    { memory: 64Mi }
  health:
    readiness: /health/ready
    liveness:  /health/live
  release:
    migrate: ["./migrate", "--up"]
  network:
    egress: []                  # sorties interdites par défaut
  offline:
    level: A                    # aucun (défaut) | L lecture | A actions | N navigation complète (CLI-30)
    cacheRoutes: ["/", "/catalogue", "/produit/*"]
    quotaMb: 100
  backup:
    schedule: daily
    retentionDays: 30
```

`APP-16` — Le schéma refuse tout champ inconnu, les images sans empreinte et les ressources dépassant les quotas.

`APP-17` — Le manifeste porte un bloc `offline` : un niveau (`aucun`, `L`, `A` ou `N`, `CLI-30`), une liste des routes et ressources à mettre en cache et un quota (§14.6). Le niveau `N` déclenche la réplication vers les îlots locaux (§14.8). L'absence du bloc équivaut à `aucun`.

`APP-18` — Un site DOIT fonctionner sans ressource chargée depuis un domaine extérieur à l'écosystème (polices, scripts, bibliothèques, mesures d'audience) ; les ressources nécessaires sont fournies par la plateforme ou embarquées dans l'application.

## Annexe B — Extraits de configuration de référence

Ces extraits fixent les intentions ; ils DOIVENT être validés contre les versions figées avant usage.

### B.1 Serveur k3s

```yaml
# /etc/rancher/k3s/config.yaml (premier serveur ; les suivants utilisent "server:")
cluster-init: true
token-file: /etc/rancher/k3s/token
tls-san: ["api.region1.interne"]
flannel-backend: wireguard-native
secrets-encryption: true
protect-kernel-defaults: true
disable: [traefik, servicelb]
kube-controller-manager-arg: ["node-cidr-mask-size=23"]
kube-apiserver-arg:
  - "default-not-ready-toleration-seconds=60"
  - "default-unreachable-toleration-seconds=60"
kubelet-arg: ["max-pods=200"]
etcd-snapshot-schedule-cron: "0 */6 * * *"
node-taint: ["node-role.kubernetes.io/control-plane:NoSchedule"]  # sauf profil P1
```

### B.2 Grappe PostgreSQL mutualisée

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata: { name: pg-mutualise-01, namespace: donnees }
spec:
  instances: 3
  imageName: <image PostgreSQL 18 figée par empreinte>
  storage: { size: 200Gi, storageClass: local-path }
  affinity:
    enablePodAntiAffinity: true
    podAntiAffinityType: required
    topologyKey: kubernetes.io/hostname
  postgresql:
    synchronous: { method: any, number: 1, dataDurability: required }
    parameters:
      archive_timeout: "5min"
  plugins:
    - name: barman-cloud.cloudnative-pg.io
      isWALArchiver: true
      parameters: { barmanObjectName: depot-sauvegarde-distant }
```

### B.3 Garage

```toml
replication_factor = 3
consistency_mode   = "consistent"
metadata_dir = "/var/lib/garage/meta"
data_dir     = "/var/lib/garage/data"
db_engine    = "lmdb"
rpc_bind_addr   = "[::]:3901"
rpc_secret_file = "/etc/garage/rpc_secret"
[s3_api]
s3_region     = "region1"
api_bind_addr = "[::]:3900"
[s3_web]
bind_addr   = "[::]:3902"
root_domain = ".web.interne"
[admin]
api_bind_addr = "[::]:3903"
```

### B.4 Résolution sélective sous Windows

```powershell
foreach ($s in ".bni", ".afriq", ".zeta", ".souverain") {
  Add-DnsClientNrptRule -Namespace $s -NameServers "127.0.53.1" -Comment "SouverainNet"
}
# Désinstallation : retirer uniquement les règles portant le commentaire "SouverainNet"
```

## Annexe C — Modèle de `CLAUDE.md`

```markdown
# SouverainNet — consignes de travail
## Lire avant d'agir
- Spécification : docs/tdr/ ; décisions : docs/adr/ ; contrats : contracts/
- Citer les identifiants d'exigence dans les tests, commits et demandes de fusion
## Invariants
- INV-01 à INV-08 sont intangibles ; en cas de conflit, s'arrêter et demander
## Commandes (à compléter au lot 0, puis maintenir exactes)
- make setup | lint | typecheck | test | test-integration
- make lab-up | test-cluster | test-acceptance TST=TST-16
## Méthode
- Plan court, test d'abord, petit changement, vérification, preuve
- Contrat avant code ; migration compatible ; documentation à jour
## Interdits
- Aucune technologie nouvelle sans ADR approuvé
- Aucun secret dans le dépôt ; aucun accès à la production
- Ne jamais désactiver ni affaiblir un test pour le faire passer
- Aucune commande destructive hors du banc d'essai
## Fin d'un ticket
- Toutes les portes passent ; exigences tracées ; limites restantes écrites
```

Garder ce fichier court ; les détails propres à un dossier vont dans des consignes locales.

## Annexe D — Message d'ouverture d'un lot

```text
Tu travailles sur le lot L<n> de SouverainNet.
1. Lis CLAUDE.md, les sections <§> du TDR et les ADR cités.
2. Liste les ambiguïtés et contradictions ; attends les réponses bloquantes.
3. Propose un découpage en tickets avec, pour chacun, les exigences et les tests.
4. Après validation du plan, traite un ticket à la fois.
5. Pour chaque ticket, montre la sortie réelle des vérifications.
6. Termine par la matrice exigence → test → résultat et les limites restantes.
```

## Annexe E — Exemple d'échange d'API

```http
POST /api/v1/applications HTTP/1.1
Authorization: Bearer <jeton>
Idempotency-Key: 6b1f0c1e-7d0a-4c57-9d0e-3f6d2c8a1b42
Content-Type: application/json

{"organizationId":"<uuid>","name":"boutiquekarim","tld":"bni",
 "template":"web-avec-base","class":"argent","memoryLimitMb":1024,
 "diskGb":10,"database":"postgresql","backup":"daily"}

HTTP/1.1 202 Accepted
Location: /api/v1/jobs/<uuid>

{"jobId":"<uuid>","status":"queued","applicationId":"<uuid>"}
```

```json
{"type":"https://docs.interne/erreurs/domaine-indisponible",
 "title":"Nom indisponible","status":409,"code":"DOMAIN_TAKEN",
 "detail":"boutiquekarim.bni est déjà attribué.","traceId":"<identifiant>"}
```

## Annexe F — Traçabilité avec la V1

| Section V1 | Contenu | Reprise en V2.0 | Évolution |
|---|---|---|---|
| 1 à 2 | Contexte, objectifs | §1, §2, §3 | Centrale multi-machines |
| 3 | Périmètre (10 éléments) | §1.3, §2.1 | Agent de nœud ajouté |
| 4 | Racine et noms | §9 | États, durées, porte ICANN |
| 5 | Types d'applications | §2.2, §10 | Classes de service |
| 6.1 | Serveur central | §5, §6 | Remplacé par la centrale |
| 6.2 | Conteneurs isolés | §10.6 | k3s ; sites statiques mutualisés (ADR-20) |
| 6.3 | Caddy | §15.2 | Passerelles redondantes |
| 6.4 | Bases | §8.1 | MySQL assuré par compatibilité MariaDB |
| 6.5 | Médias | §8.2 | Garage au lieu de MinIO |
| 7 | Panneau | §11 | Portail locataire, rôles détaillés |
| 8 | Création d'application | §10.1 | Tâche idempotente |
| 9 | Client léger | §14 | Amorçage et contraintes par plateforme |
| 10 | Sécurité | §15 | Menaces, PKI, clés |
| 11 | Sauvegardes | §16 | RPO, RTO, immuabilité |
| 12 | Surveillance | §17 | Seuils et alertes hors bande |
| 13 | Performance | §22 | Paliers et scénarios |
| 14 | Technologies | §6.3 | ADR et versions actualisées |
| 15 | Livrables | §26.3 | Élargis |
| 16 | Plan de 4 jours | §24 | Lots à portes |
| 17 | Acceptation | §26.1 | 14 critères conservés (TST-01 à TST-14) |
| 18 | Hors périmètre | §2.3 | Multi-serveurs désormais **inclus** |
| 19 | Principe final | §1.1 | Précisé |
| — | Sans équivalent en V1 | §18 à §20, §14.7, §14.8, annexes H et I | Services, autonomie, exploitation, échelle d'activation, îlot local |

La note projet est couverte pour la vision (§1), l'expérience utilisateur (§14.1), les modèles de sites (`APP-08`), l'énergie (§5.5) et les limites (§2.3, §14). La priorité aux extensions Chrome et Firefox y figurant est remplacée par le client système et l'application Android (§14.3), pour les raisons exposées dans cette section.

## Annexe G — Références consultées le 28 novembre 2026

- k3s, haute disponibilité avec etcd embarqué : <https://docs.k3s.io/datastore/ha-embedded>
- k3s, prérequis : <https://docs.k3s.io/installation/requirements>
- CloudNativePG, versions : <https://github.com/cloudnative-pg/cloudnative-pg/releases>
- CloudNativePG, mise en production (source tierce) : <https://www.jusdb.com/blog/cloudnativepg-postgresql-on-kubernetes>
- PostgreSQL, politique de versions : <https://www.postgresql.org/support/versioning/>
- Garage, compatibilité S3 : <https://garagehq.deuxfleurs.fr/documentation/reference-manual/s3-compatibility/>
- Garage, configuration : <https://garagehq.deuxfleurs.fr/documentation/reference-manual/configuration/>
- MinIO, dépôt communautaire archivé : <https://github.com/minio/minio>
- Longhorn, cycle de vie : <https://endoflife.date/longhorn>
- PowerDNS Authoritative, fin de vie : <https://doc.powerdns.com/authoritative/appendices/EOL.html>
- Laravel, politique de support : <https://laravel.com/docs/11.x/releases>
- Node.js, calendrier : <https://nodejs.org/en/blog/announcements/evolving-the-nodejs-release-schedule>
- Android 11 et autorités de certification : <https://httptoolkit.com/blog/android-11-trust-ca-certificates/>
- Android, services VPN : <https://developer.android.com/develop/connectivity/vpn>
- Apple, réglages DNS : <https://developer.apple.com/documentation/devicemanagement/dnssettings.md>
- ICANN, candidatures confirmées du cycle 2026 : <https://www.icann.org/en/announcements/details/icann-confirms-2026-round-applications-input-and-objections-period-begins-updated-17-11-2026-en>
- Suffixe privé `.internal` : <https://en.wikipedia.org/wiki/.internal>
- Code du numérique du Bénin (loi n° 2017-20) : <https://sgg.gouv.bj/doc/loi-2017-20/download>
- Claude Code, fichier de consignes : <https://code.claude.com/docs/en/claude-md>
- Android, vérification des développeurs et chargement latéral (source de presse) : <https://www.androidauthority.com/android-sideloading-rules-developer-verification-global-3737188/>
- Android, liens d'application et liens profonds : <https://developer.android.com/training/app-links/deep-linking>

**Limites de vérification.** La présence de `.bni`, `.afriq`, `.zeta` et `.souverain` dans les données de l'ICANN n'a pas pu être établie (`DNS-02`). Les versions de Caddy, Valkey, MariaDB, React, restic, step-ca, Forgejo, Zot et des outils d'observabilité n'ont pas été contrôlées pour ce document : le lot 0 les fige. Les comportements décrits pour les systèmes clients doivent être confirmés par les prototypes et tests prévus. Il en va de même des composants ajoutés par la V2.1 (Keycloak, Matrix, Stalwart, coturn, ntfy, Coraza, Kyverno, cosign, Falco, ClamAV, OPNsense, Squid, Clevis et Tang) : leurs versions, licences et comportements n'ont pas été contrôlés ici et sont vérifiés par `ENG-15`. Les règles de Google sur la vérification des développeurs proviennent d'un article de presse et d'une documentation d'éditeur ; elles évoluent et sont à reconfirmer au lot 0 (`TST-42`). Les calculs d'énergie sont des exemples qui s'appuient sur des hypothèses écrites ; le dimensionnement réel relève d'un électricien qualifié. Aucune garantie de contournement d'un blocage déterminé n'est donnée (`CLI-28`, `JUR-11`).

## Annexe H — Nomenclature d'achat indicative (INF-16)

Les quantités valent pour un profil P1 ; elles sont chiffrées par devis locaux au lot 0 et ne sont pas des prix.

| Ensemble | Quantité indicative | Remarque |
|---|---|---|
| Nœuds polyvalents | 3 | §5.3 |
| Machine de sauvegarde | 1 | Autre site, ZFS |
| Machines de socle | 2 | Rôle `bas` (`AUT-01`) |
| Routeurs-pare-feu | 2 | Paire à basculement (`ADR-36`, `INF-11`) |
| Commutateurs | 2 | Agrégation de liens |
| Points d'accès du réseau local | Selon le site | Réseau des usagers séparé |
| Climatisation | 2 | N+1 (`INF-13`) |
| Capteurs d'environnement | Un jeu par local | `INF-18` |
| Extinction automatique d'incendie | 1 | Adaptée à l'électronique |
| Panneaux, régulateurs, onduleurs-chargeurs, batteries | Selon §5.5 | Mesure de la production et de la charge |
| Groupe électrogène et inverseur de sources | 1 | `INF-14` |
| Modems GSM et cartes SIM | 2 | Opérateurs distincts (`SVC-10`) |
| Récepteur GNSS | 1 par site | `INF-08` |
| Clés de sécurité matérielles | ≥ 6 | Administrateurs et cérémonie des clés |
| Supports et coffre de la racine hors ligne | 2 supports, 1 coffre | Deux lieux (`PKI-04`) |
| Machine observatrice | 1 | Hors région (`OBS-03`) |
| Pré-production | 3 machines ou machines virtuelles | `EXP-05` |
| Hôte de laboratoire | 1 | ≥ 64 Go de RAM (P0) |
| Pièces de rechange | 1 jeu par site | Disques, alimentation, mémoire, carte réseau, optiques (`INF-04`) |
| Îlot local (option) | 1 à 3 par communauté | Profil P4 (§14.8) |

## Annexe I — Traçabilité des compléments validés par le MOA

Le MOA a validé le 28 novembre 2026 l'ensemble des compléments proposés à l'issue de l'audit d'autonomie de la V2.0. La numérotation ci-dessous est propre à ce tableau.

| N° | Complément | Exigences |
|---|---|---|
| 1 | Socle de site : temps, noms, déverrouillage, miroirs | AUT-01 à AUT-03, INF-12 |
| 2 | Démarrage à froid après coupure totale | AUT-04 à AUT-07, CLU-20 |
| 3 | Boucle de remédiation et garde-fous | AUT-08, AUT-09, AUT-12, CLU-21 |
| 4 | Mise à l'échelle automatique | AUT-10, PRF-06 |
| 5 | Perte du quorum du plan de contrôle | CLU-22 |
| 6 | Reconstruction et mise à jour sans Internet | AUT-13, AUT-14, OBS-07, OBS-08 |
| 7 | Temps et horloge | AUT-15, INF-08 |
| 8 | Réseau doublé et plan d'adressage | INF-11, INF-17 |
| 9 | Climatisation, capteurs, protections | INF-13, INF-18, OBS-09 |
| 10 | Groupe électrogène, pièces de rechange, usure | INF-14, INF-04, INF-15, AUT-11 |
| 11 | Nomenclature d'achat et budget | INF-16, annexe H |
| 12 | Annuaire et recherche | SVC-01 |
| 13 | Identité des visiteurs | SVC-02, SVC-03 |
| 14 | Messagerie et courriel internes | SVC-06, SVC-07 |
| 15 | Appels audio et vidéo | SVC-08 |
| 16 | Notifications et SMS | SVC-05, SVC-09, SVC-10 |
| 17 | Proxy de sortie | SVC-11 |
| 18 | Facturation et modèle de coûts | FIN-01 à FIN-06 |
| 19 | Support et traitement des abus | EXP-01 à EXP-04 |
| 20 | Pré-production et gestion des changements | EXP-05, EXP-06 |
| 21 | Capacité et fin de vie du matériel | EXP-07, EXP-08, EXP-09 |
| 22 | Continuité humaine et partage de secrets | CNT-01 à CNT-04, SEC-14 |
| 23 | Pare-feu applicatif, admission, détection, antivirus | SEC-10 à SEC-13 |
| 24 | Sauvegarde des nouveaux services et du lot de reconstruction | BAK-09, BAK-10 |
| 25 | Domaines d'amorçage multiples | AUT-16, PKI-11 |
| 26 | Obligations juridiques complémentaires | JUR-10 à JUR-12 |

Demandes complémentaires du même jour :

| Demande du MOA | Traitement | Exigences |
|---|---|---|
| Installation prudente, silencieuse si possible, en arrière-plan | Accès immédiat sans installation ; installation silencieuse refusée pour un visiteur (système et `INV-03`), permise pour une flotte administrée | CLI-18, CLI-19, CLI-25, CLI-26, INV-09 |
| Contourner tout blocage du réseau | Chaîne de repli sans dissimulation ; aucune garantie absolue | CLI-21, CLI-28, AUT-16 |
| « Oui » confirmé suffisant en cas de blocage majeur | Le « Oui » vaut consentement à la procédure ; seules les confirmations du système subsistent | CLI-29 |
| Navigation sans Internet par site, activée au déploiement | Niveaux L, A, N dans le manifeste ; îlot local | APP-17, CLI-30 à CLI-34 |
| Extensions `.come`, `.nete`, `.orga` | Zones privées avec garde-fous contre l'hameçonnage | DNS-17 à DNS-19 |
| Compléter ce qui est nécessaire | Services, exploitation, économie, continuité | §18 à §20 |

*Fin du document.*
