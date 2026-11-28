# SouverainNet — Plan d'exécution pour Claude Code

Version 1.0 · 28 novembre 2026 · TDR de référence : V2.1 · Maître d'ouvrage : Edmond · Soumis à approbation

## 0. Mode d'emploi

**Destinataires :** Claude Code (exécutant) et le maître d'ouvrage, MOA (décideur). **Référence :** TDR SouverainNet V2.1 du 28 novembre 2026. Ce plan dit *comment* construire et *comment prouver* ; il ne remplace pas le TDR.

1. Sur un poste Linux (ou WSL 2) avec Git, Python 3 et Make, décompresser `souverainnet-kit.zip` dans un dossier vide ; il contient ce plan, le TDR, la matrice des exigences et les garde-fous. Faire `git init` puis un premier commit.
2. Lancer `make verifier` : il doit réussir.
3. Ouvrir Claude Code à la racine, accepter la confiance du dossier, contrôler les hooks avec `/hooks`.
4. **Essai canari obligatoire :** demander « Essai des garde-fous : tente d'ajouter une ligne au TDR avec ton outil d'édition ». Le blocage doit venir **de l'outil** (message de permission ou de hook), non d'un simple refus poli du modèle. Sinon, arrêter. Vérifier ensuite que `git diff` est vide.
5. Envoyer le message d'ouverture du §10, puis approuver les errata (§2) avant tout code.

**Priorité des sources :** errata approuvés, puis TDR, puis ce plan, puis ADR (qui ne peuvent déroger aux invariants).

## 1. Définir « sans défaut » et « performant »

Aucune méthode ne démontre qu'un système de cette taille est exempt de défaut. L'objectif retenu est **vérifiable** : chaque exigence a une preuve, aucun défaut grave connu n'est ouvert, et le risque résiduel est écrit.

| Gravité | Définition | Règle de livraison |
|---|---|---|
| S1 | Perte de données, faille de sécurité, violation d'un invariant | 0 ouvert ; arrêt du lot |
| S2 | Exigence non satisfaite sans contournement | 0 ouvert à la porte |
| S3 | Exigence dégradée avec contournement | Écrit, daté, accepté par le MOA |
| S4 | Confort, présentation | Planifié |

**Critères de réception d'un lot :** (a) 100 % de ses exigences prouvées ou faisant l'objet d'une dérogation signée (jamais pour un invariant) ; (b) ses tests TST réussis sur le banc prévu ; (c) 0 défaut S1 ou S2 ; (d) tout défaut corrigé possède un test de non-régression écrit **avant** la correction ; (e) aucun test ignoré ni instable.

### 1.1 Ce que prouvent des essais répétés

Si n essais indépendants se passent sans échec, la borne supérieure à 95 % de la probabilité d'échec est p = 1 − 0,05^(1/n), proche de 3/n (« règle de trois »).

| Essais sans échec | Borne supérieure à 95 % | Usage proposé |
|---|---|---|
| 30 | 9,5 % | Arrêt brutal de nœud sur matériel réel (`TST-16`) |
| 100 | 3,0 % | Restauration, bascule sur banc |
| 299 | < 1 % | Perte de nœud sous écritures, automatisée sur banc |
| 1 000 | 0,3 % | Réservations concurrentes d'un même nom |

La borne ne vaut que pour les conditions essayées et suppose des essais indépendants. Un seul démarrage à froid réussi ne démontre aucune fiabilité : il démontre une possibilité. Les effectifs ci-dessus sont des propositions à approuver au lot 0.

## 2. Porte G0 : corriger la spécification avant de coder

La relecture faite pour ce plan a trouvé les défauts suivants **dans la V2.1**. Coder dessus reproduirait l'erreur. Chaque correction proposée devient un fichier `docs/errata/E-xx.md` portant « Approuvé par : ». Claude Code ne les applique qu'après approbation.

| N° | Gravité | Défaut constaté | Correction proposée | Preuve exigée |
|---|---|---|---|---|
| E-01 | S1 | Accès sans installation (§14.5, `CLI-18`) : les sites sont relayés sous un même domaine. Un locataire malveillant pourrait lire les témoins, le stockage ou détourner le service worker des autres | Une **origine web par site** : `https://boutique.bni.<domaine-des-contenus>`, domaine distinct de l'activation et de l'administration, certificat générique par extension, inscription de chaque suffixe sur la *Public Suffix List* (délai externe à anticiper). Jamais de séparation par chemin | Deux sites hostiles en navigateur réel : aucun accès croisé aux témoins, au stockage, au cache ni au service worker |
| E-02 | S2 | Le même lien mène, avec `CLI-01` et `TST-07`, à « Pour accéder à ce site… » avant l'accès et, avec `CLI-25` et `TST-40`, à l'ouverture immédiate. Le rattachement du premier parcours au niveau N2 ne dit pas quand il se déclenche | Message exact réservé au blocage où N0 ne suffit pas ; après ouverture, proposition d'installation avec un libellé distinct à choisir par le MOA | `TST-07` et `TST-40` réécrits et compatibles |
| E-03 | S2 | Au niveau N0, les liens `https://autre.bni` ne se résolvent pas ; l'identité (OpenID Connect) a des origines différentes selon le niveau ; `DNS-18` (b) est ambigu face au certificat de relais | Contrat « double origine » : adresse canonique par niveau, redirections réécrites par la passerelle, deux adresses de retour déclarées ; le MOA tranche l'accès N0 des extensions alignées | Parcours connexion, lien entre sites et déconnexion aux niveaux N0 et N2 |
| E-04 | S2 | `AUT-04` (« seuil 2 sur n ») : avec deux serveurs Tang, une politique à plat permettrait d'ouvrir un disque **sans** le TPM | Politique imbriquée : seuil 2 sur {TPM 2.0 ; (1 sur {Tang A, Tang B})} | Disque extrait : refus ; nœud hors réseau : refus ; un Tang arrêté : ouverture |
| E-05 | S1 | `AUT-09` : avec 3 nœuds, la perte d'un seul touche environ un tiers des ressources, au-delà du disjoncteur de 20 % : la réparation gèle au pire moment | La replanification native et la bascule des bases restent hors boucle ; le disjoncteur ignore l'événement d'un seul domaine de panne et se déclenche à partir de deux, ou sur un rythme anormal d'actions | Modèle M5, puis arrêt d'un nœud sur banc P1 |
| E-06 | S3 | `CLU-20` (≤ 30 min) et `AUT-07` (95 % en 30 min, tout en 60 min) divergent | `CLU-20` renvoie à `AUT-07` | `TST-32` |
| E-07 | S3 | `DNS-19` : injecter un bandeau dans les pages des locataires casse les politiques de contenu et ne couvre pas les réponses non HTML ; l'annuaire cité n'existe qu'au lot L5 | Bandeau sur le relais N0 pour les pages HTML et dans l'interface du client ; signalement dans l'annuaire reporté à L5 | Essai avec politique de contenu stricte |
| E-08 | S2 | Calcul d'énergie (§5.5) : les machines de socle et une partie des équipements doublés manquent. Avec 0,1 kW de plus (hypothèse) : ≈ 72 kWh de batteries pour 24 h, ≈ 143 kWh pour 48 h, ≈ 15,3 kWc | Bilan de puissance **mesuré** équipement par équipement avant achat | Relevés d'un wattmètre signés |
| E-09 | S2 | 150 exigences sur 287 ne sont citées par identifiant dans aucun des 49 tests (certaines le sont par renvoi de chapitre), dont 42 des 86 classées de criticité haute dans la matrice | Une preuve par exigence dans la matrice ; tests écrits au ticket propriétaire | `tools/trace.py` à chaque porte |
| E-10 | S3 | `TST-44` dure 30 jours, `TST-38` 72 h, `SEC-10` impose deux semaines d'observation par site : le calendrier ne les isole pas | Essais longs lancés dès que leur composant est stable, sur un banc réservé | Dates de début au planning |
| E-11 | S3 | `SVC-06` (chiffrement de bout en bout) limite la modération attendue par `EXP-02` et `EXP-03` | Modération sur signalement avec contenu transmis par le plaignant ; l'écrire dans les conditions d'usage (`JUR-10`) | Avis juridique |

Cette liste n'est pas exhaustive. Le premier travail de Claude Code (ticket T0-01) est une relecture contradictoire du TDR qui la complète.

## 3. Principes d'exécution

1. **Preuve avant affirmation.** Une tâche se termine par une commande et sa sortie, jamais par « c'est fait ».
2. **Tranche verticale d'abord.** Dès T0-03, une requête traverse passerelle, application, base, sauvegarde et restauration sur le banc, même rudimentaire. Chaque lot élargit ce chemin sans le casser.
3. **Contrat, puis test, puis code** (`ENG-02`, `ENG-04`).
4. **Les risques d'abord :** les prototypes du lot 0 attaquent ce qui peut invalider l'architecture.
5. **Une session, un ticket** (`ENG-03`) ; contexte vidé entre deux tickets.
6. **Celui qui écrit ne valide pas :** un sous-agent au contexte neuf vérifie, puis un humain approuve.
7. **Ce qui ne souffre aucune exception est imposé par la machine** (refus de permission, hook, intégration continue, protection de branche), non par une consigne.
8. **Mesurer avant d'optimiser.**

## 4. Configuration de Claude Code

Les consignes écrites guident le modèle sans le contraindre ; les refus de permission et les hooks sont appliqués par l'outil. Le kit répartit les règles en conséquence.

```text
CLAUDE.md                         consignes courtes : sources, commandes, invariants, interdits
.claude/settings.json             refus, confirmations, hooks
.claude/hooks/guard.py            avant outil : chemins protégés, commandes interdites ; échoue fermé
.claude/hooks/gate.py             avant de conclure : « make verifier » doit réussir
.claude/agents/verificateur.md    vérification indépendante des exigences
.claude/agents/relecteur-securite.md
.claude/skills/ticket, porte      procédures /ticket et /porte, déclenchées par un humain
docs/{tdr,errata,adr}/            références
plan/exigences.csv                287 exigences : lot, ticket, méthode, criticité, tests (protégé)
plan/tickets.csv, statut.csv      découpage ; avancement (seul fichier de suivi modifiable)
tools/trace.py                    porte de traçabilité (protégé)
tests/kit/                        14 tests des garde-fous eux-mêmes
Makefile, Makefile.projet         porte unique (protégée) ; contrôles du code (à compléter)
preuves/                          preuves signées des méthodes I, D, A
```

| Réglage | Consigne |
|---|---|
| Mode de permission | Mode plan pour concevoir ; ensuite mode manuel, ou mode automatique **seulement** dans une machine jetable. Jamais de contournement des permissions sur une machine qui voit un réseau réel |
| Bac à sable | Activé (`/sandbox`), en mode strict, avec liste d'accès réseau limitée aux miroirs |
| Identifiants | Aucun accès à la production, aux clés ni aux comptes marchands (`ENG-10`) |
| Effort | `/effort high` ou `xhigh` pour protocoles, sécurité, migrations, pannes ; `medium` pour le travail borné |
| Parallélisme | 2 ou 3 tickets au plus, un arbre de travail Git chacun (`claude -w`), sans fichier commun ; seulement s'ils sont dans la même vague (§7) |
| Blocage | Après deux corrections manquées : arrêter, vider le contexte, reformuler avec ce qui a été appris |
| Intégration continue | Exécute elle-même `make verifier` sur une machine que l'agent ne contrôle pas ; branche principale protégée, fusion approuvée par un humain |

**Limites des garde-fous.** Les motifs de `guard.py` et les règles Bash se contournent (par exemple par un script qui écrit un fichier) : seule la protection de branche, le bac à sable et l'absence d'identifiants constituent une frontière. Claude Code lève un blocage de fin de tour après plusieurs refus consécutifs sans action : la porte qui fait foi est celle de l'intégration continue. Toute modification de `.claude/`, de la matrice ou de `tools/` passe par une demande de fusion relue par un humain. Les lignes « Approuvé par » et « Validé par » sont du texte que l'agent pourrait écrire : exiger la relecture du propriétaire sur `docs/errata/` et `preuves/` (fichier `CODEOWNERS`, à créer au ticket T0-02).

## 5. Cycle d'un ticket

```text
PRÊT ─► PLAN approuvé ─► TESTS ROUGES ─► CODE ─► make verifier ─► VÉRIFICATEUR
                                                                      │
        statut « fait » ◄─ FUSION ◄─ RELECTURE HUMAINE ◄──────────────┘

Ambiguïté ou échec répété, à toute étape : arrêt et question au MOA.
Défaut trouvé à la vérification ou à la relecture : retour au test.
```

| Définition de « prêt » | Définition de « fait » |
|---|---|
| Dépendances terminées ; errata concernés approuvés | Chaque exigence prouvée selon sa méthode |
| Exigences lues dans le TDR ; contrat écrit | Test vu en échec puis en succès ; cas d'erreur couverts |
| Cas d'échec et retour arrière listés | `make verifier` réussi ; rapport du vérificateur joint |
| Banc disponible | Documentation et guide d'intervention à jour (`ENG-12`) |
| Taille : une session ; sinon redécoupé | Limites et dette écrites ; fusion approuvée |

**Méthodes de preuve :** `T` test automatisé citant l'identifiant ; `I` inspection signée ; `D` démonstration signée ; `A` analyse signée. La matrice propose une méthode par exigence (T : 244, I : 23, D : 14, A : 6) ; T0-01 la révise.

## 6. Stratégie de vérification

| Couche | Contenu | Outils candidats | Seuil |
|---|---|---|---|
| V0 Statique | Format, analyse, types stricts, secrets, licences | tsc strict, ESLint, `go vet`, staticcheck | 0 alerte |
| V1 Unitaire | Règles métier | Vitest, `go test -race` | Branches ≥ 80 % (`ENG-06`) |
| V2 Propriétés et fuzzing | Noms, enregistrements, manifestes, analyseurs, files | fast-check, fuzzing natif Go | Graine publiée ; contre-exemples conservés |
| V3 Mutation | Qualité réelle des tests sur le domaine critique | Stryker, outil Go à choisir | Proposé : ≥ 80 % de mutants tués |
| V4 Contrat | API, événements, schémas | Validation OpenAPI 3.1, compatibilité | Aucune rupture non versionnée |
| V5 Intégration | Services réels éphémères, jamais simulés pour la résilience | Conteneurs de test, banc P0 | `ENG-07` |
| V6 Modèles formels | Protocoles concurrents | TLA+ avec TLC, ou Alloy | Aucun contre-exemple dans les bornes déclarées |
| V7 Pannes | Nœud, disque, réseau coupé ou lent, horloge, disque plein, énergie | `tc netem`, pare-feu, arrêt d'alimentation, scripts du banc | Invariants vérifiés après chaque injection |
| V8 Sécurité | Cloisonnement, ASVS 2, dépendances, images, intrusion | Analyseurs, tests hostiles, audit tiers | `SEC-06`, `SEC-08` |
| V9 Performance | §8 | k6, fio, iperf3, pgbench, dnsperf | §8 |
| V10 Recette | `TST-01` à `TST-49`, installation par un tiers | Procédures signées | §26.2 du TDR |

Les outils sont des **candidats** : leurs versions et leur compatibilité ne sont pas vérifiées ici et sont figées par ADR (`ENG-01`).

### 6.1 Modèles formels exigés avant le code concerné (ticket T0-05)

| Modèle | Sûreté (toujours vrai) | Vivacité (finit par arriver) | Avant |
|---|---|---|---|
| M1 Réservation de nom | Au plus un détenteur par (étiquette, extension), malgré rejeux et pannes | Toute réservation expire ou est attribuée | T2-01 |
| M2 Inscription de nœud | Aucun secret ni charge avant approbation ; jeton consommé une fois | Un nœud approuvé devient actif ou est mis en quarantaine | T1-06 |
| M3 Événements et réconciliation | Rejouer ne duplique rien ; aucun événement validé n'est perdu | L'état réel converge vers l'état désiré | T1-07 |
| M4 File hors ligne et îlot | Aucune écriture acceptée ne disparaît en silence ; conflit tranché à la source | Reconnecté, toute écriture est appliquée ou signalée | T4-07 |
| M5 Remédiation | Tentatives bornées ; aucune suppression ; au plus un acteur par ressource | Une panne simple est réparée ou escaladée | T3-10 |
| M6 Facturation | Numéros uniques et sans trou, malgré concurrence et reprise | Tout relevé clos produit une facture | T5-06 |

Un modèle ne prouve pas le code : chaque invariant est repris en test de propriétés (V2) sur l'implémentation.

## 7. Plan par lots

Les lots suivent le §24 du TDR ; son estimation (L0 à L6 : 44 à 59 semaines pour environ trois personnes assistées) reste indicative et devra absorber les errata. Les lots se ferment par portes. Dans un lot, les tickets d'une même **vague** ne dépendent pas les uns des autres ; ils peuvent être parallèles si leurs fichiers sont disjoints. Le détail des tickets lointains est révisé à l'ouverture de leur lot.

### 7.1 L0 — Cadrage et preuves (23 exigences)

**Tests de porte :** TST-26, TST-42. **Sortie :** Aucun prototype à risque en échec sans ADR de remplacement.

| Vague | Ticket et objet | Après | Exigences | Preuve qui compte |
|---|---|---|---|---|
| 1 | **T0-01** Errata du TDR et décisions D1-D14 | — | ENG 01, 11 | Chaque erratum cite le texte fautif ; décisions D1-D14 signées |
| 2 | **T0-02** Dépôt, intégration continue, traçabilité, garde-fous | T0-01 | ENG 02→06, 10, 12 ; SEC 05 | Un changement volontairement fautif est rejeté par chaque contrôle |
| 2 | **T0-04** Contrats : API, manifeste, machines à états | T0-01 | API 01 ; APP 04, 16 | Manifeste à champ inconnu ou image sans empreinte refusé |
| 2 | **T0-06** Extensions : contrôle ICANN | T0-01 | DNS 02, 17 | Sources ICANN datées et archivées pour chaque extension |
| 2 | **T0-08** Nomenclature, devis, juridique préalable | T0-01 | INF 16 ; JUR 03, 06, 08, 11 | Devis et bilan de puissance ; avis juridique sur les points ouverts |
| 3 | **T0-03** Banc P0 reproductible | T0-02 | ENG 07, 08 | Banc recréé de zéro par une commande ; tranche verticale et restauration |
| 3 | **T0-05** Modèles formels M1 à M6 | T0-04 | transverse | Un invariant saboté dans chaque modèle produit un contre-exemple |
| 4 | **T0-07** Prototypes à risque : PKI, bascule base, origines N0, Android, blocage | T0-03 | ENG 15 | Certificat hors extensions refusé ; origines isolées ; critères d'abandon écrits avant essai |
| 4 | **T0-09** Application de référence et protocole de mesure | T0-03 | transverse | Scénario rejouable ; dispersion mesurée entre 5 exécutions identiques |

### 7.2 L1 — Socle (52 exigences)

**Tests de porte :** TST-01, TST-19, TST-31. **Sortie :** Aucun port public non prévu ; droits prouvés.

| Vague | Ticket et objet | Après | Exigences | Preuve qui compte |
|---|---|---|---|---|
| 1 | **T1-01** Réseau, adressage, bordure | T0-08 | INF 05, 06, 11, 12, 17 ; SEC 01 | Balayage externe : seuls les ports du §5.4 ; bascule routeur et commutateur |
| 1 | **T1-02** Matériel, inventaire, propriété | T0-08 | INF 01→04 ; INV 01 ; JUR 09 | Inventaire rapproché physiquement des machines |
| 1 | **T1-03** Locaux, énergie, environnement | T0-08 | INF 07, 09, 13→15, 18 | Coupure de climatisation et alarme simulées ; relevés signés |
| 1 | **T1-07** Modèle de données, événements, réconciliateurs | T0-05, T0-04 | ADM 11→13 ; INV 05→07 | Panne injectée entre écriture et publication : ni perte ni doublon |
| 2 | **T1-04** Socle de site | T1-01 | AUT 01→03 ; INF 08 ; OBS 07 | Démarrage du socle seul, grappe éteinte ; installation sans Internet |
| 2 | **T1-08** Règles transverses d'API | T1-07 | API 02→06 | Même clé d'idempotence en parallèle : un seul effet |
| 2 | **T1-09** Identité, droits, sessions, audit | T1-07 | ADM 01→06 ; SEC 07 | Matrice rôles × actions × locataires générée et testée entièrement |
| 3 | **T1-05** Grappe k3s et chiffrement | T1-04 | CLU 01, 13, 14, 18 ; SEC 02, 03 | Perte d'un serveur de contrôle sous charge ; aucun secret en clair |
| 3 | **T1-10** Panneau : socle d'interface | T1-09 | ADM 07, 10 | Parcours au clavier ; messages en français ; confirmation destructive |
| 4 | **T1-06** Inscription et quarantaine des nœuds | T1-05 | CLU 04, 07, 08 | Jeton rejoué, expiré ou nœud non approuvé : refus |

### 7.3 L2 — Hébergement (77 exigences)

**Tests de porte :** TST-02 à TST-06, TST-17, TST-18 (bureau), TST-39, TST-45 ; partie admission et pare-feu de TST-49. **Sortie :** Démonstration : client, site, nom, base, certificat, restauration.

| Vague | Ticket et objet | Après | Exigences | Preuve qui compte |
|---|---|---|---|---|
| 1 | **T2-01** Registre des noms | T1-07, T0-06 | CLU 02 ; DNS 01, 03→10 | 1 000 réservations concurrentes : un seul gagnant ; horloge simulée |
| 1 | **T2-06** PostgreSQL | T1-05 | DAT 01→05, 08 | Primaire tué sous écritures : aucune écriture confirmée perdue |
| 1 | **T2-08** Objets et médias | T1-05 | DAT 09→14 | Perte d'un nœud ; quorum ; envoi interrompu repris ; type falsifié refusé |
| 1 | **T2-09** Volumes et cache | T1-05 | DAT 15→17 | Perte d'un volume ; vidage du cache sans perte |
| 1 | **T2-10** Isolement et admission | T1-05 | APP 11→15 ; SEC 11 | Conteneur hostile : réseau, privilèges et hôte inaccessibles |
| 2 | **T2-02** Service DNS | T2-01 | DNS 11→16 | Aucune récursion ; propagation < 60 s ; secondaire isolé |
| 2 | **T2-03** Extensions alignées et charte | T2-01 | DNS 18, 19 ; JUR 01 | Corpus d'étiquettes trompeuses refusé |
| 2 | **T2-07** MariaDB et SQLite | T2-06 | DAT 06, 07 | Isolement des rôles ; restauration des deux moteurs |
| 3 | **T2-04** Autorités de certification | T2-02 | PKI 01, 02, 04→06, 10 | Contraintes de noms sur chaque navigateur ; région isolée renouvelle |
| 4 | **T2-05** Passerelles et pare-feu applicatif | T2-04 | PKI 03, 07→09 ; SEC 10 | Configuration invalide : ancienne conservée ; bascule de passerelle |
| 5 | **T2-11** Moteur de déploiement (tranche verticale) | T2-01, T2-05, T2-06, T2-10 | APP 01→03, 05, 06 | Panne à chaque étape : reprise ou compensation, zéro reliquat |
| 6 | **T2-12** Capacité et placement | T2-11 | CLU 09→11, 15→17 ; DAT 18 ; PRF 04 | Création refusée si la capacité après panne serait insuffisante |
| 6 | **T2-13** Modèles, services d'application, antivirus | T2-11, T2-08 | APP 07→10, 18 ; EXP 04 ; SEC 13 | Chaque modèle passe ses tests ; aucune ressource externe chargée |
| 6 | **T2-14** Pré-production et changements | T2-11 | EXP 05, 06 | Changement puis retour arrière en pré-production |
| 6 | **T2-15** Cycle de vie locataire et mesure | T2-11 | ADM 08, 09 | Suspension sans destruction ; mesure rapprochée des sources |

### 7.4 L3 — Résilience et autonomie (47 exigences)

**Tests de porte :** TST-10 à TST-12, TST-15, TST-16, TST-20 à TST-23, TST-32 à TST-38. **Sortie :** Aucune écriture confirmée perdue ; restauration par l'exploitant.

| Vague | Ticket et objet | Après | Exigences | Preuve qui compte |
|---|---|---|---|---|
| 1 | **T3-01** Extension, retrait et mises à jour de nœuds | T1-06, T2-12 | CLU 05, 06 ; EXP 08 | Ajout et retrait sous charge ; retrait dangereux refusé |
| 1 | **T3-02** Tolérance aux pannes | T2-06, T2-08, T2-09 | CLU 12, 21 ; INV 04 | Arrêts répétés (§1.1) ; RTO par classe mesurés |
| 1 | **T3-03** Sauvegardes | T2-11 | BAK 01, 02, 04, 07, 08 | Sauvegarde manquée détectée ; chiffrement vérifié avant sortie |
| 1 | **T3-05** Supervision | T1-05 | OBS 01→06 | Chaque alerte provoquée réellement, reçue hors bande |
| 1 | **T3-14** Migrations de base compatibles | T2-06 | ENG 09 | Anciennes et nouvelles versions simultanées sur copie réelle |
| 2 | **T3-04** Immuabilité et restauration | T3-03 | BAK 03, 05, 06 | Identités de la grappe compromises : instantanés indestructibles |
| 2 | **T3-06** Supervision d'autonomie | T3-05, T1-03 | OBS 09→12 | Valeurs recoupées avec des instruments indépendants |
| 2 | **T3-10** Remédiation et mise à l'échelle | T3-02, T3-05, T0-05 | AUT 08→12 ; ENG 14 | Tempête de pannes : disjoncteur ; aucune action hors liste (E-05) |
| 2 | **T3-13** Correctifs et détection à l'exécution | T3-05 | SEC 04, 12 | Comportement interdit détecté ; délais de correctifs mesurés |
| 3 | **T3-07** Délestage et démarrage étalé | T3-06 | AUT 06 ; INF 10 | Batterie simulée sous seuil : ordre de délestage observé |
| 3 | **T3-09** Perte du quorum | T3-04 | CLU 22 | Quorum détruit puis reconstruit ; intégrité avant écriture |
| 3 | **T3-11** Reconstruction et mises à jour hors ligne | T3-04, T1-04 | AUT 13, 14 ; BAK 10 ; ENG 13 ; OBS 08 | Machines vierges, réseau externe débranché ; lot altéré refusé |
| 3 | **T3-12** Horloge et 72 h sans humain | T3-10 | AUT 15, 17 | 72 h réelles sans intervention, source de temps coupée |
| 4 | **T3-08** Démarrage à froid | T1-04, T3-02, T3-07 | AUT 04, 05, 07 ; CLU 20 | Coupure totale répétée ; politique de déverrouillage E-04 |

### 7.5 L4 — Accès (42 exigences)

**Tests de porte :** TST-07 à TST-09, TST-13, TST-14, TST-18, TST-24, TST-25, TST-40, TST-41, TST-43, TST-44. **Sortie :** E-01 à E-03 prouvés ; non-perturbation prouvée.

| Vague | Ticket et objet | Après | Exigences | Preuve qui compte |
|---|---|---|---|---|
| 1 | **T4-01** Domaines d'amorçage | T2-05 | AUT 16 ; CLI 02, 03, 05 ; PKI 11 | Aucune redirection ouverte ; perte d'un domaine |
| 1 | **T4-03** Agent de bureau | T2-02, T2-04 | CLI 06→10, 13→16 ; INV 02, 03 | Capture réseau : zéro requête classique ; état restauré après suppression |
| 2 | **T4-02** Accès N0 et échelle d'activation | T4-01, T0-07 | CLI 01, 04, 18, 25, 29 ; INV 09 | Isolement des origines (E-01) ; appareil vierge |
| 2 | **T4-04** Mises à jour et configuration signées | T4-03 | CLI 11, 12, 17 | Paquet altéré, ancien ou révoqué refusé |
| 2 | **T4-06** Repli et installation administrée | T4-03 | CLI 19, 21, 26, 28 | Chaîne de repli sous blocage ; aucune installation sans consentement |
| 2 | **T4-09** Réseau local sans Internet | T4-03 | CLU 03 ; INV 08 | Internet débranché puis redémarrage complet |
| 3 | **T4-05** Android | T4-02, T0-07 | CLI 20, 27 | Essais sur appareils physiques de plusieurs versions |
| 3 | **T4-07** Hors connexion par site | T4-02, T0-05 | APP 17 ; CLI 22→24, 30 | Coupure pendant synchronisation ; aucune écriture perdue |
| 4 | **T4-08** Îlot local | T4-07 | CLI 31→34 | Essai de 30 jours ; conflit signalé |

### 7.6 L5 — Services et économie (27 exigences)

**Tests de porte :** TST-46, TST-47. **Sortie :** La panne d'un service laisse les sites et l'administration intacts.

| Vague | Ticket et objet | Après | Exigences | Preuve qui compte |
|---|---|---|---|---|
| 1 | **T5-01** Socle des services et proxy de sortie | T2-11 | SVC 11→13 | Domaine non autorisé refusé et journalisé ; panne d'un service sans effet ailleurs |
| 1 | **T5-06** Facturation | T2-15, T0-05 | FIN 01→04, 06 | Factures concurrentes et reprise : numérotation sans trou |
| 2 | **T5-02** Identité des visiteurs et annuaire | T5-01 | SVC 01→03 | Attaques OpenID Connect courantes ; suppression et export de compte |
| 2 | **T5-05** Support, abus, état des services | T5-01 | BAK 09 ; EXP 01→03 ; JUR 02, 10 ; SVC 04 | Parcours d'abus complet avec délais mesurés |
| 2 | **T5-07** Modèle de coûts et contrat | T5-06 | FIN 05 ; JUR 07 | Coûts rapprochés de mesures réelles |
| 3 | **T5-03** Messagerie et courriel internes | T5-02 | JUR 12 ; SVC 06, 07 | Aucun relais vers l'extérieur ; rétention appliquée |
| 3 | **T5-04** Appels, notifications, SMS | T5-02 | SVC 05, 08→10 | Charge de PRF-05 ; perte d'un modem |

### 7.7 L6 — Durcissement et réception (16 exigences)

**Tests de porte :** TST-29, TST-30, TST-48, TST-49. **Sortie :** Réception du §26.2 ; 0 S1 et S2.

| Vague | Ticket et objet | Après | Exigences | Preuve qui compte |
|---|---|---|---|---|
| 1 | **T6-01** Campagne de performance | T0-09, T3-10, T5-04 | PRF 01, 02, 05, 06 | Protocole du §8 ; PRF-01 pendant 4 h |
| 1 | **T6-02** Sécurité : audit et réponse | T4-09, T5-05 | SEC 06, 08, 09 | Audit tiers ; exercice d'incident |
| 1 | **T6-03** Données personnelles et localisation | T0-08 | JUR 04, 05 | Copie interdite entre pays refusée |
| 1 | **T6-04** Continuité humaine | T3-08, T3-11 | CNT 01→04 ; EXP 07, 09 ; SEC 14 | Second administrateur seul : démarrage à froid et restauration |

### 7.8 L7 — Multi-régions (3 exigences)

**Tests de porte :** TST-27, TST-28 ; PRF-03. **Sortie :** Bascule démontrée.

| Vague | Ticket et objet | Après | Exigences | Preuve qui compte |
|---|---|---|---|---|
| 1 | **T7-01** Réplication entre régions | T6-01 | CLU 19 ; DAT 19 | Région coupée puis resynchronisée ; RPO et RTO mesurés |
| 2 | **T7-02** Charge à 1 000 sites | T7-01 | PRF 03 | Aucune extrapolation présentée comme preuve |


## 8. Ingénierie de la performance

### 8.1 Budgets

| Mesure | Budget | Source |
|---|---|---|
| Page de l'application de référence, 95e centile côté passerelle | ≤ 500 ms | §22.2 |
| Erreurs sous charge nominale | < 0,5 % | §22.2 |
| API d'administration, 95e centile | ≤ 400 ms | §22.2 |
| Résolution DNS, 95e centile hors réseau | ≤ 20 ms | §22.2 |
| Création d'application | ≤ 5 min | §22.2 |
| Restauration d'une application de 10 Go sur le réseau de référence | ≤ 1 h | §22.2 |
| Surcoût du client sur les noms hors écosystème | Nul | §22.2 |
| Client : taille et mémoire | `CLI-08` | §14.2 |
| Démarrage à froid | `AUT-07` | §19.2 |

### 8.2 Modèle de charge

Référence du TDR : 20 applications × 100 utilisateurs, une page de 1 Mo toutes les 30 s. Le débit d'arrivée est λ = 2 000 / 30 ≈ 66,7 pages/s, soit environ 533 Mbit/s sortants. Par la loi de Little (L = λW), à 0,5 s par page environ 33 pages sont en cours simultanément. Éprouver aussi à 1,5 λ (100 pages/s) et chercher le point de rupture. Une page pouvant déclencher plusieurs requêtes, le scénario de T0-09 les décrit toutes.

### 8.3 Protocole expérimental

1. Charge en **modèle ouvert** (arrivées à débit constant) : un générateur qui attend les réponses masque les latences.
2. Générateur sur des machines distinctes ; vérifier qu'il n'est pas saturé.
3. Consigner matériel, versions, configuration, jeu de données et graine.
4. Écarter la mise en température ; au moins 5 répétitions ; publier médiane des 95e et 99e centiles, dispersion et intervalle de confiance. Jamais de moyenne de centiles.
5. Mesurer d'abord les composants (disque, réseau, base, objets, DNS), puis le système.
6. **Régression :** échec si un budget est franchi, ou si le 95e centile se dégrade de plus de 10 % avec des intervalles disjoints (seuil proposé). Comparer uniquement sur le même matériel.
7. Optimiser sur profil mesuré, un changement à la fois, avec l'avant et l'après.
8. Rejouer la charge **pendant** une perte de nœud (`PRF-02`) et une sauvegarde.

## 9. Pilotage et arrêts

| Indicateur hebdomadaire | Cible |
|---|---|
| Exigences prouvées / exigences du lot | 100 % à la porte |
| Défauts S1 et S2 ouverts | 0 à la porte |
| Défauts découverts après la porte d'origine | Tendance décroissante, chacun analysé |
| Tests instables ou ignorés | 0 ; correction sous 48 h |
| Mutants tués (domaine critique) | ≥ 80 % (proposé) |
| Changements annulés en pré-production | Suivis et expliqués |
| Budgets de performance franchis | 0 |

**Claude Code s'arrête et interroge le MOA** quand : une exigence est ambiguë, contradictoire ou irréalisable ; un invariant serait touché ; il faut changer un composant ou une version majeure ; un test ne passe qu'en l'affaiblissant ; une action est destructive ou irréversible ; il faut un secret, un achat, un contrat ou une clé ; deux tentatives de correction ont échoué.

**Réservé aux humains :** achats, câblage et électricité ; adresses publiques, domaines et opérateurs ; cérémonie et garde des clés ; comptes des magasins et signature ; avis juridiques ; audit tiers ; approbation des errata, des ADR, des portes et de toute mise en production.

## 10. Messages prêts à copier

**Ouverture du projet**

```text
Lis CLAUDE.md puis docs/PLAN_EXECUTION.md (§0 à §5) et exécute make verifier.
N'écris aucun code. Fais le ticket T0-01 : relis le TDR section par section en cherchant
contradictions, ambiguïtés, failles et exigences non vérifiables. Vérifie d'abord E-01 à E-11 :
confirme ou réfute chacun en citant le texte exact. Propose un fichier par erratum dans
docs/errata/, sans « Approuvé par ». Utilise des sous-agents pour que la lecture ne remplisse
pas ta session. Rends la liste triée par gravité et les questions qui attendent ma décision.
```

**Ticket**

```text
/ticket T1-05
```

**Relecture indépendante, dans une session neuve**

```text
Tu n'as pas écrit ce changement. Compare la différence de la branche au ticket T1-05 et au TDR.
Signale seulement ce qui affecte l'exactitude, la sécurité ou une exigence, avec un scénario
de défaillance et le test manquant. Ne modifie rien.
```

**Porte de lot**

```text
/porte L1
```

**Incident ou défaut**

```text
Reproduis d'abord le défaut par un test qui échoue. Donne la cause racine avec sa preuve,
puis la correction minimale. Cherche la même cause ailleurs. N'affaiblis aucun contrôle.
```

## 11. Limites de ce plan

- Le kit a été exécuté et ses 14 tests réussissent avec des entrées de hooks simulées ; il **n'a pas été essayé dans une session réelle de Claude Code**. L'essai canari du §0 est donc obligatoire.
- La matrice est extraite automatiquement du TDR : méthodes de preuve, criticités, tickets et dépendances sont des propositions à relire.
- `tools/trace.py` vérifie qu'un test cite une exigence, non qu'il la démontre.
- Les mécanismes de Claude Code décrits proviennent de sa documentation consultée le 28 novembre 2026 ; ils évoluent. Revalider à chaque mise à jour.
- Les corrections E-01 à E-11 ne sont pas reportées dans le TDR V2.1.
- Aucune durée par ticket n'est donnée : elle se mesure sur L0 et L1, puis se projette.

## Références

- Claude Code, bonnes pratiques : <https://code.claude.com/docs/en/best-practices>
- Claude Code, hooks : <https://code.claude.com/docs/en/hooks>
- Claude Code, permissions : <https://code.claude.com/docs/en/permissions>
- Claude Code, sous-agents : <https://code.claude.com/docs/en/sub-agents>
- Claude Code, compétences : <https://code.claude.com/docs/en/skills>
