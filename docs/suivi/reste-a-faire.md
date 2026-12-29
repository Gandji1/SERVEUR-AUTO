# Ce qui reste à faire — recensement par exigence (état au 2026-12-29)

> **PRIORITÉS P0 du MOA (2026-12-29)** : voir `docs/suivi/priorites-p0.md` (administration configurable et évolution du code sans arrêter les sites ; pont de courriel dans les deux sens). Elles passent avant tout le reste de ce recensement.

Analyse en lecture seule du dépôt (branche `ccr-5fc13b2f-msja0i` au commit `be19c11`, fusion de T5-01) rédigée par l’agent h37. Rien n’a été exécuté pour l’écrire,
sauf `python3 tools/trace.py` et des recherches dans le dépôt : tout ce qui n’est pas lisible dans un fichier cité est « non vérifié ».
Aucune case « Approuvé par », « Validé par » ou « Ratifiée par » n’est remplie. Ce document n’est pas une preuve : les preuves sont les essais exécutés et les relevés signés.

Sources lues : `plan/exigences.csv` (287), `plan/statut.csv` (74 « fait », 18 « en_cours », 195 « a_faire »), `docs/suivi/coordination.md`, `docs/suivi/decisions-moa-a-signer.md`,
`docs/suivi/verification-2026-12-02.md`, `docs/suivi/porte-L1.md`, `docs/exploitation/{installation,mise-en-service-pilote,services-transverses}.md`, `docs/decisions/registre.md`, `docs/errata/E-36.md`,
le TDR (§2.2, §5.1, §6.4, §8, §10, §11.2, §14, §20), `contracts/openapi.yaml`, `apps/api/migrations/`, `tests/`, `infra/`.
Le champ `resume` de `plan/exigences.csv` est tronqué à environ 150 caractères : le texte complet a été relu dans le TDR quand le résumé ne suffisait pas.

## Légende

| Cat. | Sens |
|---|---|
| A | Code à écrire, sans machine (essai local, conteneur ou grappe k3d simulée suffisent) |
| B | Code livré, preuve incomplète : vérification indépendante, câblage, trou connu, valeur sans source |
| C | Code livré, preuve finale exigeant du matériel ou un environnement réel (ZFS, TPM, onduleur, GNSS, appareils, Keycloak ou quay.io, Internet réel) : « non vérifié », dispositions prêtes |
| D | Non-code : décision du MOA (renvoi à `docs/suivi/decisions-moa-a-signer.md`), achat, juridique, cérémonie, inspection, démonstration ou analyse signée (méthodes I, D, A) |
| E | En cours (agents h32 à h36) : non jugé |

Une exigence n’a qu’une catégorie : celle qui gouverne la prochaine action. Un reste secondaire (par exemple un appareil réel après une vérification indépendante) est dit dans la colonne « ce qui reste ».
« Vérificateur » = vérification indépendante par l’agent `verificateur`, préalable à toute modification de `plan/statut.csv`, qui reste au coordinateur.

## 1. Résumé chiffré

Exigences : 287. « Fait » : 74. Non faites : 213, classées ci-dessous.

| Lot | Total | Fait | A | B | C | D | E | Non faites |
|---|---|---|---|---|---|---|---|---|
| L0 | 23 | 3 | 2 | 2 | 5 | 10 | 1 | 20 |
| L1 | 52 | 23 | 4 | 2 | 8 | 14 | 1 | 29 |
| L2 | 77 | 46 | 7 | 14 | 4 | 4 | 2 | 31 |
| L3 | 47 | 2 | 16 | 17 | 11 | 1 | 0 | 45 |
| L4 | 42 | 0 | 5 | 17 | 6 | 2 | 12 | 42 |
| L5 | 27 | 0 | 13 | 3 | 1 | 4 | 6 | 27 |
| L6 | 16 | 0 | 3 | 1 | 3 | 9 | 0 | 16 |
| L7 | 3 | 0 | 3 | 0 | 0 | 0 | 0 | 3 |
| **Total** | 287 | 74 | 53 | 56 | 38 | 44 | 22 | 213 |

Lecture : 53 exigences (catégorie A) demandent encore du code que rien n’empêche d’écrire ici ; 56 (B) demandent d’abord une vérification indépendante ou un câblage ; 38 (C) attendent du matériel ou un
environnement réel ; 44 (D) ne sont pas du code ; 22 (E) sont aux mains des agents h32 à h36.
Le statut « a_faire » de `plan/statut.csv` ne dit PAS « rien n’est écrit » : il couvre aussi tout le code livré non encore accepté par un vérificateur (catégorie B). Les 18 « en_cours » du statut sont des exigences
d’outillage ou d’inspection (ENG-xx, DNS-02, DNS-17, API-01, CLU-08, CLU-18, DAT-06, INV-05, INV-06, SEC-05) et non les exigences des agents en cours.

Le nombre « fait » (74) ne bouge que par une vérification indépendante : la catégorie B (56) est le réservoir le plus proche d’un « fait », sans garantie (seul le vérificateur le dira).

## 2. Par lot

### L0 — Cadrage, contrats, prototypes

| Exigence | Cat. | Ce qui reste | Dépend de |
|---|---|---|---|
| API-01 (T0-04) | A | Générer les clients typés depuis contracts/openapi.yaml (aucun générateur repéré dans package.json ni Makefile.projet) et un test de fraîcheur ; déclarer 400/409/422 par opération (docs/suivi/L0.md) | openapi.yaml partagé |
| DNS-02 (T0-06) | D | Preuve preuves/DNS-02.md déposée (2 783 candidatures, .come exclue) : signature du MOA ; contrôle hebdomadaire E-13 à rejouer avec accès IANA/ICANN | MOA ; sortie réseau |
| DNS-17 (T0-06) | D | Liste signée Ed25519 et garde-fous DNS-18 livrés (D34) ; reste la liste réelle des extensions signée par la clé du MOA | MOA (clé de signature) |
| ENG-01 (T0-01) | D | Inspection : ADR approuvés ; preuves/ENG-01.md à signer par le MOA | MOA |
| ENG-03 (T0-02) | B | Vérifier la fiche de ticket complète (objectif, fichiers, tests attendus, critère de fin) : tests/depot/portes.test.ts ne contrôle que l’appartenance et l’acyclicité | vérificateur |
| ENG-04 (T0-02) | B | Aucun contrôle automatique du cycle (plan, test rouge, code, preuve) dans l’historique : méthode de vérification à définir | vérificateur |
| ENG-05 (T0-02) | C | Matrice publiée avec le résultat d’une intégration continue réelle : make verifier non exécutable ici (quay.io, nightly.tlapl.us refusés) | CI réelle ; hôtes réseau |
| ENG-06 (T0-02) | C | Tests d’intégration avec services réels éphémères exécutés en CI ; porte complète jamais rejouée dans cet environnement | CI réelle ; hôtes réseau |
| ENG-07 (T0-03) | C | Preuves de résilience sur machines virtuelles ou réelles ; banc P0 décrit en code, non exécuté (hôte ≥ 64 Go avec KVM, tests/depot/banc.test.ts) | hôte P0 / matériel |
| ENG-08 (T0-03) | E | Installateurs de rôles et rendu selon l’inventaire en cours (h32) ; preuve finale : installation d’une région depuis des machines vierges | h32 ; machines vierges |
| ENG-10 (T0-02) | C | Analyse gitleaks de l’historique en CI (gitleaks vert en local, porte L1) ; aucune clé réelle produite | CI réelle |
| ENG-11 (T0-01) | D | Preuve preuves/ENG-11.md : signature du MOA | MOA |
| ENG-12 (T0-02) | D | Inspection : documentation livrée avec chaque lot ; validation du MOA | MOA |
| ENG-15 (T0-07) | A | Prototypes T0-07 restants : bascule PostgreSQL (lab/prototypes/cnpg/bascule.sh prêt), chiffrement des journaux WAL par Barman Cloud (décision A2), Firefox et WebKit ; Clevis/TPM et Android exigent des appareils | décision A2 ; appareils pour Clevis/Android |
| INF-16 (T0-08) | D | Nomenclature docs/achats/nomenclature-P1.md prête ; devis réels et budget : achat du MOA | MOA |
| JUR-03 (T0-08) | D | Avis du juriste sur le Code du numérique (dossier docs/juridique/dossier.md) puis preuves/JUR-03.md | juriste ; MOA |
| JUR-06 (T0-08) | D | Avis sur les autorisations d’hébergement et de liaisons, par pays ; conditionne aussi la levée de D7 (E-36) | juriste ; MOA |
| JUR-08 (T0-08) | D | Registre des licences docs/juridique/licences.md à valider ; publication des sources AGPL | juriste ; MOA |
| JUR-11 (T0-08) | D | Avis par pays sur les transports chiffrés de repli (CLI-28), l’installation administrée (CLI-26) et les liaisons | juriste ; MOA |
| SEC-05 (T0-02) | C | Analyse des dépendances et des images à chaque construction : osv-scanner exige api.osv.dev (refusé ici) ; syft et osv-scanner absents de l’image de l’API ; péremption de la base de failles hors ligne sans valeur (décision MOA) | hôte api.osv.dev ; MOA |

### L1 — Socle

| Exigence | Cat. | Ce qui reste | Dépend de |
|---|---|---|---|
| ADM-03 (T1-09) | C | Codes de secours livrés et prouvés en navigateur réel (commit 61b13b2) ; preuve Keycloak non rejouable ici ; lien de 30 min sans canal de remise (D7, SVC-10) : le MOA tranche la fermeture par la branche « codes de secours » (porte-L1 §2.3) | Keycloak (quay.io) ; MOA |
| ADM-05 (T1-09) | A | Sessions du realm « locataires » : portail locataire non construit (écart D32) ; tests de session exigent Keycloak | portail locataire (lot panneau) ; Keycloak |
| AUT-01 (T1-04) | C | Deux machines de socle sur alimentations distinctes : simulation en conteneur seulement (tests/socle) ; exige le matériel | matériel |
| AUT-03 (T1-04) | D | Démonstration d’une console hors bande (écran, clavier, série ou IPMI isolé) sur site | matériel ; MOA |
| CLU-08 (T1-06) | B | Quarantaine et révocation prouvées (tests/grappe/noeuds, tests/integration/noeuds) ; renouvellement des secrets d’application exposés non démontré (statut en cours) | vérificateur |
| CLU-18 (T1-05) | A | Essai manquant (verification-2026-12-02 point 3) : image publiée de l’API (h28 livrée), deux répliques servant des requêtes, chacune branchée sur souverain-controle-pg | grappe partagée (flock) |
| INF-01 (T1-02) | D | Inspection : profil P1 minimum à la mise en production (inventaire et devis signés) | MOA |
| INF-02 (T1-02) | D | Inspection : ECC, disques à protection d’alimentation, interface de gestion sur les machines achetées | achat ; MOA |
| INF-03 (T1-02) | D | Inventaire (infra/materiel/inventaire.yaml, gabarit vide) à remplir : série, propriétaire, emplacement, garantie | MOA |
| INF-04 (T1-02) | D | Pièces de rechange critiques disponibles par site | achat ; MOA |
| INF-05 (T1-01) | C | Configurations prêtes (infra/reseau) ; balayage externe de la bordure réelle à faire | matériel |
| INF-06 (T1-01) | C | WireGuard et SSH à clés matérielles : configuration prête, essai sur machines réelles | matériel |
| INF-07 (T1-03) | D | Inspection du site : contrôle d’accès, registre, détection incendie, supports chiffrés | MOA |
| INF-08 (T1-04) | C | Service de temps simulé prouvé ; justesse d’une source GNSS indépendante non vérifiable sans récepteur | matériel |
| INF-09 (T1-03) | C | Exporteur d’onduleur à choisir (outil de type NUT, ENG-11) ; état réel non vérifié | matériel ; MOA (composant) |
| INF-11 (T1-01) | D | Deux routeurs et deux commutateurs de bordure par réseau logique : inspection | achat ; MOA |
| INF-12 (T1-01) | E | Rôle DHCP (Kea) et DNS interne en cours (h32) ; plan d’adressage documenté | h32 |
| INF-13 (T1-03) | D | Climatisation ou ventilation dimensionnée, mise à la terre : démonstration sur site | MOA |
| INF-14 (T1-03) | D | Groupe électrogène dès P2 (D13) : achat et démonstration | MOA |
| INF-15 (T1-03) | D | Usure des composants surveillée : règles prêtes (infra/materiel), démonstration sur matériel | matériel |
| INF-17 (T1-01) | D | Plan d’adressage documenté : inspection (infra/reseau) | MOA |
| INF-18 (T1-03) | D | Capteurs de température, humidité, eau, fumée, porte reliés à la supervision : démonstration sur site | matériel |
| INV-01 (T1-02) | D | Analyse signée de la propriété de chaque machine (registre JUR-09) ; aucune machine n’existe encore | achat ; MOA |
| INV-05 (T1-07) | B | Réconciliateur prouvé (tests/integration/donnees.test.ts) ; périmètre restant (« tout le reste dérivé et réconcilié ») non documenté : à inventorier puis vérifier | vérificateur |
| INV-06 (T1-07) | A | Test qui rapproche docs/adr/fonctions.md, versions.lock et les manifestes (une technologie par fonction) ; porter les deux politiques natives CLU-04 et CLU-08 vers Kyverno (D39, reste ouvert) | décision D39 (ratification) |
| JUR-09 (T1-02) | D | Registre de propriété des machines et supports : à tenir par le MOA | MOA |
| OBS-07 (T1-04) | A | Miroir : portée (paquets figés du socle, pas un seul paquet), mise à jour N vers N+1, exécution d’images par empreinte, intégrité npm et Go ; essais bloqués par codeberg.org (image Forgejo) | accès codeberg.org ou ADR de remplacement |
| SEC-01 (T1-01) | C | Pare-feu à refus par défaut : configurations prêtes ; balayage externe sur matériel | matériel |
| SEC-03 (T1-05) | C | Disques chiffrés et déverrouillage TPM : disposition infra/grappe/chiffrement-disques.md ; LUKS2/TPM réels non vérifiés | matériel |

### L2 — Plateforme d’hébergement

| Exigence | Cat. | Ce qui reste | Dépend de |
|---|---|---|---|
| ADM-08 (T2-15) | B | Suspension et page d’information livrées (tests/grappe/locataire-suspension.test.ts) ; valeurs sans source (convergence 15 s, grâce 5 s : C8) ; vérification indépendante non consignée | MOA (C8) ; vérificateur |
| APP-01 (T2-11) | B | Moteur et essais de grappe (arrêt brutal, compensation interrompue) livrés ; essai « création de bout en bout » à rejouer (diagnostic 2c5249e) ; vérification indépendante non consignée | grappe partagée ; vérificateur |
| APP-02 (T2-11) | B | Actions livrées, compensation corrigée (9b7b984) ; vérification indépendante non consignée | vérificateur |
| APP-03 (T2-11) | B | Image et archive ZIP livrées (dépôt d’archive HTTP, h27) ; source Git REFUSÉE (SOURCE_GIT_NOT_VERIFIED) : constructeur isolé à décider (ENG-01) | décision MOA (constructeur Git) |
| APP-05 (T2-11) | A | Construction isolée absente ; aucun outil pour pousser et signer l’image d’un locataire (la plateforme ne fait que vérifier) ; syft et osv-scanner absents de l’image API | décision constructeur ; clé de signature du MOA |
| APP-06 (T2-11) | A | Exécutant de migration de base d’application absent (migrer répond 501 après sauvegarde) ; reste de la mise à jour progressive livré et essayé sur k3d | — |
| APP-07 (T2-13) | B | Exemples exécutés contre PostgreSQL, Valkey, Garage, Mailpit réels ; lancement de ffmpeg injecté, binaire non figé dans versions.lock | ADR/versions.lock (ffmpeg) ; vérificateur |
| APP-10 (T2-13) | A | Applications d’exemple des 6 modèles dynamiques : image d’exemple = empreinte nulle (modeles/techniques/*.yaml) ; seul le statique passe déploiement, sauvegarde, restauration | registre Zot de la grappe |
| APP-14 (T2-10) | C | RuntimeClass gvisor et règle d’admission prouvées ; runsc absent de versions.lock et de tous les rôles d’installation : isolation non vérifiée | matériel/noyau ; versions.lock |
| APP-15 (T2-10) | B | Limites par application prouvées en grappe (admission, suspension) ; vérification indépendante non consignée | vérificateur |
| CLU-02 (T2-01) | B | Écriture unique du registre prouvée ; copie asynchrone vers les autres régions et promotion manuelle isolée dépendent de T7-01 | A-lot réplication (T7-01) |
| CLU-09 (T2-12) | E | Placement multi-machines (zones, répliques) en cours (h32) ; reste : étiquette de zone posée à l’inscription (A6), Longhorn replica-zone-soft-anti-affinity à ratifier | h32 ; MOA (A6) |
| CLU-15 (T2-12) | D | Méthode A : analyse signée (α < 1 sur mesures observées) ; garde livrée (tests/contracts/capacite.test.ts) | MOA |
| DAT-03 (T2-06) | A | Essai manquant : privée de ses répliques, la grappe refuse de confirmer au lieu de perdre (retiré car instable) ; politique appliquée déjà prouvée | grappe partagée (flock) |
| DAT-05 (T2-06) | A | Exécution de la scission non codée (infra/platform/cnpg/README.md l.31) : seule la décision (100 bases, 70 % disque, latence) est prouvée | h32 (CNPG) ; grappe |
| DAT-06 (T2-07) | E | Installateur MariaDB en cours (h32) ; essai de grappe 5/5 exécuté, écarts listés ; Galera sur trois machines non vérifié | h32 |
| DAT-12 (T2-08) | B | Publication sérialisée et réconciliation livrées ; garde-fou entre processus reposant sur la vérification après écriture ; plafonds et délais sans source (C1, D10) | MOA ; vérificateur |
| DAT-14 (T2-08) | A | Coffre de clés de données non câblé : objets sensibles non chiffrés côté application (D8) ; composant du coffre à décider | décision MOA (coffre) |
| DAT-17 (T2-09) | B | ACL Valkey et quota mesuré livrés ; décision D11 (instance dédiée ou noeviction, 256 Mo allkeys-lru) ; recensement iovalkey à revérifier | MOA (D11) ; vérificateur |
| DNS-07 (T2-01) | A | Routes de transfert (demander, accepter, refuser, d’office) répondent 501 ; renouvellement des certificats à la génération (T2-04) et des accès (T4-02, T5-02, T5-03) à prouver | openapi.yaml ; migrations |
| DNS-16 (T2-02) | D | Analyse preuves/DNS-16.md rédigée : validation du MOA | MOA |
| EXP-04 (T2-13) | B | Antivirus (clamd réel) prouvé ; limites de débit contre le spam de la messagerie dépendent de T5-03 | services L5 |
| EXP-05 (T2-14) | B | Préproduction livrée (tests/grappe/preproduction.test.ts) ; la preuve de préproduction reste saisie par l’appelant ; trois machines réelles non vérifiées | vérificateur ; matériel |
| JUR-01 (T2-03) | D | Charte docs/juridique/charte-nommage.md et preuves/JUR-01.md : relecture du juriste, délais à fixer, signature du MOA | juriste ; MOA |
| PKI-02 (T2-04) | C | Matrice de refus prouvée sur OpenSSL, Go, node:tls et Chromium ; les autres plateformes et navigateurs (Firefox, Safari, Windows, macOS, Android) non vérifiés | appareils |
| PKI-04 (T2-04) | D | Cérémonie répétée sur clés éphémères (infra/pki/ceremonie.sh) ; cérémonie réelle avec témoin | MOA |
| PKI-05 (T2-04) | B | Alerte d’intermédiaire à 180 jours livrée ; alerte de certificat de site à 10 jours sans source de certificats (A5) | décision MOA (A5) |
| PKI-06 (T2-04) | C | Câblage de POST /extensions prouvé seulement par des tests Keycloak non exécutés ici | Keycloak (quay.io) |
| PKI-09 (T2-05) | C | Deux passerelles actives et VRRP : banc passerelles prouvé ; adresses flottantes sur réseau réel ; décision B6 (actives/passives) | réseau réel ; MOA (B6) |
| PRF-04 (T2-12) | B | Mesure iperf3 stockée et affichée ; plafond de débit par défaut à trancher (A3) ; aucune péremption des mesures | MOA (A3) |
| SEC-13 (T2-13) | B | ClamAV réel et adaptateur prouvés ; vérification indépendante non consignée ; signatures du miroir (OBS-07) | vérificateur |

### L3 — Tolérance aux pannes, sauvegardes, supervision, autonomie

| Exigence | Cat. | Ce qui reste | Dépend de |
|---|---|---|---|
| AUT-04 (T3-08) | C | Politique de déverrouillage livrée ; TPM 2.0, PCR 7, Tang, Clevis/LUKS2 réels non vérifiés (v35, sous réserve) | matériel |
| AUT-05 (T3-08) | C | Repli de Shamir 3/5 jamais éprouvé sur un emplacement LUKS2 réel | matériel |
| AUT-06 (T3-07) | A | Exécutants réels du délestage (réduction, arrêt ordonné) : aucun livré ; valeurs de configuration sans source (F10) | grappe k3d ; MOA (F10) |
| AUT-07 (T3-08) | A | Orchestrateur appelé par aucun processus (lieu d’exécution à décider, F16) ; essais E-06 manquants (arrêt long, sans Internet, caches vidés) ; 6 étapes sur 21 projetées sur k3d | décision F16 ; grappe |
| AUT-08 (T3-10) | A | Exécutants réels de la liste fermée (redémarrer, replacer, cordonner…) absents : SOUVERAIN_REMEDIATION_EXECUTANTS refusée tant qu’aucun n’existe | grappe k3d |
| AUT-09 (T3-10) | B | Garde-fous prouvés (3 tentatives, pause 10 min, jamais de suppression) ; lectures (a) à (f) de h15 à ratifier | MOA ; vérificateur |
| AUT-10 (T3-10) | A | Exécutant de mise à l’échelle absent (moteur livré, gelé par le disjoncteur) ; mesure de réaction PRF-06 | grappe k3d |
| AUT-11 (T3-10) | B | Ticket de maintenance automatique livré ; vérification indépendante non consignée | vérificateur |
| AUT-12 (T3-10) | B | Journal et vue panneau câblés (h17) ; test attendant l’entrée relancer_tache corrigé (d75c0d7) ; vérification indépendante non consignée | vérificateur |
| AUT-13 (T3-11) | A | Installation système et jonction k3s depuis le lot, planification trimestrielle, pipeline de version non livrés (v33, sous réserve) | décision F8 (contenu du lot) |
| AUT-15 (T3-12) | A | Mutation .tard vers .tot dans maintenantSur non détectée (v34) : test à ajouter, sans effet de fond | — |
| AUT-17 (T3-12) | C | 72 h réelles (TST-38) non exécutées ; escalade au-delà de 72 h non prouvée ; relevé de dérive signé E-29 absent | matériel ; 72 h |
| BAK-01 (T3-03) | A | Sauvegarde non câblée pour volumes, objets (restic) et MariaDB ; configuration obligatoire en production à trancher (A7) | décision A7 |
| BAK-02 (T3-03) | A | Restauration à un instant donné : journaux WAL non câblés (décision A2) ; restauration d’une seule base à vérifier | décision A2 |
| BAK-03 (T3-04) | B | Restauration d’application complète livrée ; secrets : forme dossier seulement ; Kubernetes Secrets, volumes Longhorn, MariaDB, etcd non câblés | vérificateur |
| BAK-04 (T3-03) | B | Chiffrement age, sommes, vérification hebdomadaire livrés ; age non figé dans versions.lock (B1) | décision B1 |
| BAK-05 (T3-04) | C | Instantanés ZFS sous hold, copie déconnectée, site de sauvegarde : scripts contrôlés en texte seulement ; rest-server hors versions.lock (B2) ; Garage : clé en écriture non établie | matériel ; décision B2 |
| BAK-06 (T3-04) | C | Exercice enregistré et non automatisé (machines vierges, TST-22) ; échantillon de 10 % sans source | machines vierges ; MOA (C4) |
| BAK-07 (T3-03) | A | Archivage WAL non câblé en production : l’alerte de retard ne s’évalue jamais ; Barman Cloud ou ADR de remplacement | décision A2 |
| BAK-08 (T3-03) | B | Supervision (règles, Alertmanager, Alloy, Loki) et inventaire sauvegardés ; Grafana et registre d’images à confirmer | vérificateur |
| BAK-10 (T3-11) | A | Planification et vérification trimestrielles du lot ; conservation hors ligne en deux lieux relève du MOA | MOA (lieux) |
| CLU-05 (T3-01) | A | Seconde approbation du retrait (A1) : route retirer refuse 403 APPROVAL_REQUIRED ; essai sous charge grappe réelle non vérifié (inotify) | décision A1 ; F12 |
| CLU-06 (T3-01) | B | Mise à jour progressive prouvée par essais d’outil ; essai sous charge (tests/grappe/noeuds.test.ts) non vérifié : limite fs.inotify de l’hôte | décision F12 |
| CLU-12 (T3-02) | A | Test ROUGE : RTO de la classe Or ≤ 30 s, base mesurée à 40–51 s ; réglage de détection (node-monitor-grace-period) ou ADR ; tolérances par classe posées par l’admission (E-34) non codées | décision F1, F2 |
| CLU-20 (T3-08) | B | Coupure totale répétée sur k3d prouvée (4 nœuds Ready en ~117 s) ; ordre des classes non imposé, essais E-06 manquants (v35, sous réserve) | vérificateur |
| CLU-21 (T3-02) | A | Règle d’alerte OBS-01 « au-delà de la capacité de réserve » absente de infra/supervision/prometheus/regles/alertes.yml, avec son test (v31 : REFUSÉ) | — |
| CLU-22 (T3-09) | B | Reconstruction etcd exécutée à la main ; essai de grappe renvoie « non vérifié » (3e serveur, inotify) ; garde en option (F7) | décision F12, F7 |
| ENG-09 (T3-14) | B | Migrations compatibles livrées (tests/integration/migrations-compatibles.test.ts) ; statut en cours ; vérifier les nouvelles migrations 0090-0099 | vérificateur |
| ENG-13 (T3-11) | A | Pipeline qui produit le lot à chaque version et le teste sur banc vierge (v33, sous réserve) | banc vierge pour la preuve |
| EXP-08 (T3-01) | D | Effacement cryptographique jamais effectué par le plan de contrôle (a_fournir_sur_materiel) ; preuve sur matériel | matériel |
| INF-10 (T3-07) | A | Exécutants du délestage absents ; seuils 40/20 et hystérésis sans source (F10) | décision F10 |
| INV-04 (T3-02) | A | Mutation synchronous_commit: local non détectée par l’essai de grappe (v31) : test de la réplication synchrone à écrire | grappe partagée (flock) |
| OBS-01 (T3-05) | B | 28 règles et 6 critiques essayées ; règle de capacité de réserve manquante (CLU-21) | CLU-21 |
| OBS-02 (T3-05) | C | Courriel et signal local prouvés sur banc ; modem SMS réel : essai prêt (docs/exploitation/essai-hors-bande-materiel.md), non exécuté ; composant de passerelle SMS non choisi (B5) | matériel ; décision B5 |
| OBS-03 (T3-05) | C | Observateur extérieur : banc simulé ; machine du MOA sur une autre liaison à fournir | matériel |
| OBS-04 (T3-05) | B | Journaux cloisonnés par locataire livrés ; tableaux Grafana par locataire non faits (décision) | décision MOA |
| OBS-05 (T3-05) | B | Rapport mensuel livré ; minuterie systemd (B4) non exécutée sous systemd réel | décision B4 |
| OBS-06 (T3-05) | B | 19 guides rejoués ; compte rendu sous 5 jours : gabarit docs/exploitation/compte-rendu-incident.md | vérificateur |
| OBS-08 (T3-11) | C | Reconstruction d’une région depuis des machines vierges sans Internet (TST-33) : non exécutée (v33, sous réserve) | machines vierges |
| OBS-09 (T3-06) | C | Modèle de mesures livré ; exporteurs de production (onduleur, capteurs, groupe, wattmètre) non choisis | matériel ; décision ENG-11 |
| OBS-10 (T3-06) | C | Mesure des liaisons livrée ; bascule automatique vers la liaison de secours non implémentée (F4) | matériel ; décision F4 |
| OBS-11 (T3-06) | B | Indicateurs d’autonomie calculés ; tolérances de recoupement sans source | MOA ; vérificateur |
| OBS-12 (T3-06) | B | Actions automatiques et changements visibles (câblage h17) ; vérification indépendante non consignée | vérificateur |
| SEC-04 (T3-13) | B | Délais de correctifs calculés sur données réelles et alerte sur Prometheus réel ; vérification indépendante non consignée | vérificateur |
| SEC-12 (T3-13) | C | Règles validées par Falco 0.45.2 réel ; détection d’un événement réel non vérifiée (pilote eBPF, CAP_SYS_RESOURCE absent) | noyau/matériel |

### L4 — Clients et accès

| Exigence | Cat. | Ce qui reste | Dépend de |
|---|---|---|---|
| APP-17 (T4-07) | E | Bloc offline du manifeste (niveau, routes et ressources en cache, quota) en cours (h34, T4-07) ; contrat dans contracts/souverain.schema.json (fichier partagé) | h34 |
| AUT-16 (T4-01) | D | Configuration signée et alerte à 90 jours livrées ; achat de deux domaines chez deux bureaux (D2) | achat ; MOA |
| CLI-01 (T4-02) | B | Page d’amorçage prouvée en Chromium ; Firefox, WebKit, WebView non vérifiés ; délai de sonde 4 s sans source | vérificateur ; appareils |
| CLI-02 (T4-01) | C | Certificat public et zone servie par les serveurs de noms du MOA : certificats publics et DNS-01 réels non vérifiés | domaine acheté ; Internet réel |
| CLI-03 (T4-01) | B | QR, portail local et fichier à empreinte livrés (tests/contracts/qr.test.ts) ; lecture sur appareils non vérifiée | vérificateur |
| CLI-04 (T4-02) | A | Aucun test ne cite CLI-04 : écrire l’essai « après activation, tout site s’ouvre sans nouveau message » (Chromium + agent en conteneur) | agent h30 livré |
| CLI-05 (T4-01) | B | Redirection limitée aux noms valides : tests livrés ; vérification indépendante non consignée | vérificateur |
| CLI-06 (T4-03) | B | Agent Go livré, 14 mutations rouges, capture réseau en conteneur ; Go 1.27.4 non utilisé (go 1.24 faute d’accès go.dev) | vérificateur ; toolchain |
| CLI-07 (T4-03) | B | Prouvé par capture réseau en conteneur Linux ; Windows et macOS non vérifiés | vérificateur ; appareils |
| CLI-08 (T4-03) | C | Mesures (20 Mo installés, 30 Mo mémoire) à faire sur chaque système réel | appareils |
| CLI-09 (T4-03) | C | Absence d’icône VPN : constat sur appareils réels | appareils |
| CLI-10 (T4-03) | C | Désactivation en deux actions et désinstallation complète : prouvées en conteneur Linux ; Windows (NRPT, certutil) et macOS non vérifiés | appareils |
| CLI-11 (T4-04) | B | Paquets signés, retour arrière, versions révoquées refusées : tests livrés ; signatures de code réelles non vérifiées | vérificateur ; clés du MOA |
| CLI-12 (T4-04) | B | Fichier signé, cache, rotation de clé testés ; recouvrement des appareils restés sur une clé ancienne à décider | MOA |
| CLI-13 (T4-03) | B | Aucune télémétrie prouvée en conteneur ; journaux serveur à adresses tronquées à vérifier | vérificateur |
| CLI-14 (T4-03) | B | Écoute sur bouclage seulement : tests livrés | vérificateur |
| CLI-15 (T4-03) | B | Résolveurs du réseau local sans réseau mondial : tests conteneur ; réseau local réel non vérifié | vérificateur |
| CLI-16 (T4-03) | B | État avant installation et après suppression comparé (Linux conteneur) ; Windows et macOS non vérifiés | vérificateur ; appareils |
| CLI-17 (T4-04) | C | Sonde d’activité face aux restrictions d’accès au réseau local des navigateurs : navigateurs réels non vérifiés | appareils |
| CLI-18 (T4-02) | B | Relais de passerelle prouvé en Chromium réel (tests/securite/n0-*.test.ts) ; autres navigateurs non vérifiés | vérificateur |
| CLI-19 (T4-06) | E | Refus de l’installation silencieuse et paquets N3 (h35, T4-06) | h35 |
| CLI-20 (T4-05) | D | Inscription du MOA au programme de développeurs vérifiés (démarche D3, H) ; prototype Android (h35) | MOA ; h35 |
| CLI-21 (T4-06) | E | Repli sous blocage réseau (h35, T4-06) ; deux domaines d’amorçage : achat (D2) | h35 ; MOA |
| CLI-22 (T4-07) | E | Quota hors connexion de 100 Mo (h34, T4-07) | h34 |
| CLI-23 (T4-07) | E | Cache limité au contenu déclaré (h34, T4-07) | h34 |
| CLI-24 (T4-07) | E | État visible hors connexion, file jamais perdue (h34, T4-07) | h34 |
| CLI-25 (T4-02) | B | Ouverture N0 puis proposition une seule fois par session : tests livrés (tests/integration/acces-n0.test.ts) | vérificateur |
| CLI-26 (T4-06) | E | Paquet N3 MSI et PKG (h35, T4-06) ; application Android de gestion de parc : non livrée | h35 |
| CLI-27 (T4-05) | E | Liens d’application Android vérifiés (h35, T4-05) ; mesure TST-42 sur appareils | h35 ; appareils |
| CLI-28 (T4-06) | E | Chaîne de repli en quatre étapes (h35, T4-06) | h35 ; JUR-11 |
| CLI-29 (T4-02) | B | Un « Oui » vaut consentement à la procédure N2 : contrats testés ; enchaînement natif réel non vérifié | vérificateur ; appareils |
| CLI-30 (T4-07) | E | Niveaux L, A, N du manifeste (h34, T4-07) | h34 |
| CLI-31 (T4-08) | A | Îlot : copie asynchrone en lecture seule des sites offline.level N ; inscrit comme nœud ; source de vérité jamais sur l’îlot | h34 (T4-07) ; réplication T7-01 |
| CLI-32 (T4-08) | A | Écritures de l’îlot mises en file et transmises, conflits tranchés à la source (récepteur idempotent de h34 réutilisable) | h34 |
| CLI-33 (T4-08) | A | Vue différenciée DNS-14 pour l’îlot et message « disponible seulement avec Internet » | h34 |
| CLI-34 (T4-08) | A | Îlot surveillé comme un nœud, capacité plafonnée par site répliqué, retrait par CLU-05 | CLU-05 (A1) |
| CLU-03 (T4-09) | E | Région isolée : créations de noms refusées tant que le registre est injoignable (h34, T4-09) | h34 |
| INV-02 (T4-03) | B | Non-perturbation prouvée par capture réseau en conteneur ; Windows et macOS non vérifiés | vérificateur ; appareils |
| INV-03 (T4-03) | B | Consentement et réversibilité prouvés en conteneur Linux ; autres systèmes non vérifiés | vérificateur ; appareils |
| INV-08 (T4-09) | E | Autonomie régionale sans Internet (h34, T4-09) | h34 |
| INV-09 (T4-02) | B | Accès de repli sans installation prouvé en Chromium ; autres navigateurs et plateformes non vérifiés | vérificateur |
| PKI-11 (T4-01) | C | Alerte à 30 jours livrée ; deux émetteurs publics distincts réels non vérifiés (DNS-01 réel) | domaine acheté ; Internet réel |

### L5 — Services de l’écosystème, exploitation, facturation

| Exigence | Cat. | Ce qui reste | Dépend de |
|---|---|---|---|
| BAK-09 (T5-05) | A | Brancher les bases de la messagerie, de l’identité et de la facturation aux sources de sauvegarde (classe Or) ; conservation des factures | services T5-02/03 ; h36 |
| EXP-01 (T5-05) | A | Canal de support (tickets, niveaux, délais mesurés) : aucun code | — |
| EXP-02 (T5-05) | A | Formulaire public de signalement sans compte, accusé 24 h, retrait provisoire motivé, avertissement, recours, conservation des preuves : aucun code | JUR-02 |
| EXP-03 (T5-05) | A | Retrait immédiat et conservation sécurisée des preuves : aucun code ; transmission aux autorités selon JUR-10 | JUR-10 |
| FIN-01 (T5-06) | E | Plans tarifaires versionnés (h36, T5-06) | h36 |
| FIN-02 (T5-06) | E | Relevés et factures numérotées sans trou (h36, T5-06) | h36 |
| FIN-03 (T5-06) | E | Suspension graduée en cas d’impayé (h36, T5-06) | h36 |
| FIN-04 (T5-06) | E | Paiements enregistrés manuellement (h36, T5-06) | h36 |
| FIN-05 (T5-07) | E | Modèle de coûts (h36, T5-07) | h36 |
| FIN-06 (T5-06) | E | Export comptable CSV et rapport de rentabilité (h36, T5-06) | h36 |
| JUR-02 (T5-05) | D | Conditions d’usage à rédiger puis valider par un juriste | juriste ; MOA |
| JUR-07 (T5-07) | D | Contrat d’hébergement et engagement de service : gabarit par h36 (T5-07) ; validation juridique | juriste ; MOA |
| JUR-10 (T5-05) | D | Procédure de transmission aux autorités avec un juriste | juriste |
| JUR-12 (T5-03) | D | Qualification juridique de la facturation et du courriel interne avant leur ouverture | juriste |
| SVC-01 (T5-02) | A | Annuaire et recherche interne : seul le code de service existe (services-transverses.ts) ; consentement à l’indexation | T5-01 |
| SVC-02 (T5-02) | A | Identité de visiteur OIDC (realm dédié) : aucun code ; Keycloak non joignable ici | T5-01 ; Keycloak |
| SVC-03 (T5-02) | A | Second facteur facultatif des visiteurs, récupération sans courriel externe | SVC-02 |
| SVC-04 (T5-05) | A | Portail d’état public hébergé hors de la région décrite : aucun code | OBS-03 |
| SVC-05 (T5-04) | A | Notifications (canal UnifiedPush ; Web Push retiré par D18) : aucun code | SVC-09 |
| SVC-06 (T5-03) | A | Messagerie instantanée interne (ADR-28) : aucun composant déployé ni intégré | T5-02 |
| SVC-07 (T5-03) | A | Courriel interne (Stalwart, ADR-48) : SMTP_URL est un contrat sans relais livré ; aucune boîte | T5-02 |
| SVC-08 (T5-04) | A | Appels audio/vidéo WebRTC et relais STUN/TURN sur nœuds du MOA : aucun code | T5-02 |
| SVC-09 (T5-04) | A | Serveur ntfy compatible UnifiedPush : aucun déploiement | — |
| SVC-10 (T5-04) | C | Deux modems GSM de deux opérateurs sur le socle : composant non choisi (B5) ; banc à récepteur d’essai seulement | matériel ; décision B5 |
| SVC-11 (T5-01) | B | Proxy de sortie livré (h33) : essais Squid en réseau interne, politiques réseau en grappe ; non vérifié de façon indépendante ; Squid absent de versions.lock | vérificateur ; ENG-01 |
| SVC-12 (T5-01) | B | Services isolés et classe Argent ou Or : catalogue et réconciliateur livrés ; non vérifié de façon indépendante | vérificateur |
| SVC-13 (T5-01) | B | Activation d’un service seulement après ses essais ; la plateforme ne rejoue pas les essais (preuve fournie par l’opérateur) | vérificateur |

### L6 — Charge, sécurité, continuité humaine

| Exigence | Cat. | Ce qui reste | Dépend de |
|---|---|---|---|
| CNT-01 (T6-04) | D | Deux administrateurs formés, formation chronométrée (TST-48) | MOA |
| CNT-02 (T6-04) | D | Cérémonie de partage de Shamir 3/5 en deux lieux ; outil infra/reconstruction/conservation.py prêt | MOA ; cérémonie |
| CNT-03 (T6-04) | D | Procédure d’indisponibilité du MOA chez un tiers de confiance | MOA |
| CNT-04 (T6-04) | D | Exercice annuel d’absence du MOA | MOA |
| EXP-07 (T6-04) | D | Revue trimestrielle de capacité (analyse signée) | MOA |
| EXP-09 (T6-04) | D | Test des guides à chaque exercice | MOA |
| JUR-04 (T6-03) | D | Données de santé : formalités et avis écrit (D8) | juriste ; MOA |
| JUR-05 (T6-03) | D | Règles de localisation par locataire : inspection ; garde logicielle avant copie inter-régions à écrire avec T7-01 | T7-01 ; juriste |
| PRF-01 (T6-01) | C | Campagne 20 applications, 100 utilisateurs, 50 Go de médias sur banc dimensionné (protocole T0-09 prêt) | matériel |
| PRF-02 (T6-01) | C | 200 applications et perte d’un nœud en charge sur banc dimensionné | matériel |
| PRF-05 (T6-01) | C | Services de l’écosystème sous charge cible : services L5 à construire d’abord | L5 ; matériel |
| PRF-06 (T6-01) | A | Réaction de la mise à l’échelle en moins de 2 minutes : exige l’exécutant AUT-10 ; mesure sur k3d possible | AUT-10 |
| SEC-06 (T6-02) | A | Vérification OWASP automatisée (injection, XSS, CSRF, contrôle d’accès) de l’API et du panneau : aucun test ne cite SEC-06 | — |
| SEC-08 (T6-02) | D | Audit par un tiers qualifié avant ouverture aux données réelles | MOA ; achat |
| SEC-09 (T6-02) | A | Plan de réponse aux incidents : écrire la procédure et rejouer un exercice (gabarit docs/exploitation/compte-rendu-incident.md existant) | — |
| SEC-14 (T6-04) | B | Reconstitution du repli de Shamir journalisée prouvée (tests/integration/demarrage-froid.test.ts) ; cérémonie réelle à faire (CNT-02) | MOA |

### L7 — Régions multiples et parc

| Exigence | Cat. | Ce qui reste | Dépend de |
|---|---|---|---|
| CLU-19 (T7-01) | A | Région principale unique par application ; copies asynchrones : aucun code de réplication entre régions | grappes simulées (inotify F12) |
| DAT-19 (T7-01) | A | Grappe PostgreSQL répliquée (Or) et copie planifiée des objets (rclone) avec retard mesuré et alerté : aucun code | CLU-19 ; JUR-05 |
| PRF-03 (T7-02) | A | 1 000 sites : simulation documentée (registre, DNS, passerelles) permise par le texte ; matériel dimensionné sinon | T7-01 |

## 3. Code à écrire maintenant, sans machine (catégorie A), en lots d’agents indépendants

Règles communes à tous les lots : `docs/suivi/reprise/regles-agents.md` ; un test qui échoue sur le défaut avant le code ; mutation ; un commit par étape ; jamais de `git add -A` ; tests sous `tests/` qui citent l’identifiant.
Numérotation des migrations : prochaine libre = **0100**. Utilisées par les agents en cours : 0090-0093 (h34), 0095-0099 (h36). 0089 et 0094 sont vides : ne pas les réutiliser sans accord du coordinateur.
Chaque lot reçoit une plage disjointe ci-dessous ; la plage inutilisée est rendue.
Fichiers partagés (un seul agent à la fois, en bloc minimal, à signaler dans le rapport) : `apps/api/src/principal.ts`, `apps/api/src/http/serveur.ts`, `contracts/openapi.yaml`, `contracts/souverain.schema.json`, `versions.lock`, `apps/api/src/outils/sauvegardes-env.ts`, `plan/statut.csv` (coordinateur seul).
Convention déjà employée par h26, h27, h33 : un contrôleur par fichier dans `apps/api/src/http/` et UNE ligne dans `serveur.ts` ; pour `openapi.yaml`, ajouter un bloc contigu en fin de la section `paths` et rebaser avant chaque fusion.

Ordre proposé : la vague 1 peut partir en parallèle immédiatement (aucun fichier partagé, ou un bloc minimal) ; la vague 2 attend la fusion de h32 à h36 ; la vague 3 attend des décisions du MOA (liste en fin de section).

#### Vague 1 — immédiatement, en parallèle

### A1 — Exécutants réels de remédiation, de délestage et de mise à l’échelle, orchestrateur de démarrage à froid (vague 1)

- Exigences A couvertes : AUT-06, AUT-07, AUT-08, AUT-10, INF-10, PRF-06.
- Fichiers touchés : nouveaux `apps/api/src/infra/executants-k8s.ts`, `apps/api/src/outils/demarrage-froid.ts` (point d’entrée d’exploitation), `tests/grappe/executants.test.ts`, `tests/integration/demarrage-froid-entree.test.ts` ; bloc minimal dans `principal.ts` (SOUVERAIN_REMEDIATION_EXECUTANTS, route lecture seule `GET /demarrage-froid`, métrique `deverrouillage_repli_a_renouveler`) et une ligne dans `serveur.ts`
- Migrations : aucune attendue (0100 à 0102 réservées si une table d’exécution est nécessaire)
- Dépendances : grappe partagée `souverain-grappe-essai` sous `flock /tmp/grappe.lock`, ressources préfixées, jamais détruite ; décisions F10 (seuils, ordre d’arrêt) et F16 (lieu d’exécution de l’orchestrateur) : écrire avec les valeurs de `delestage_configuration`, sans en inventer ; ne touche pas `apps/api/src/domaine/remediation.ts` (liste fermée v1 figée par empreinte)
- Preuve visée : chaque action de la liste fermée exécutée sur k3d (redémarrer, replacer, cordonner, mettre à l’échelle), disjoncteur respecté, essais E-06 manquants (arrêt long, sans Internet, caches vidés) ; matériel (BMC, relais, onduleur) : « non vérifié »

### A2 — Trous de preuve de la tolérance aux pannes (vague 1)

- Exigences A couvertes : CLU-21, INV-04, DAT-03, CLU-12, AUT-15, CLU-18.
- Fichiers touchés : `infra/supervision/prometheus/regles/alertes.yml` (règle de capacité de réserve), `tests/infra/alertes-obs01.test.ts`, `tests/grappe/tolerance-pannes.test.ts`, `tests/grappe/postgresql*.test.ts`, `tests/integration/horloge.test.ts`, `tests/grappe/plan-de-controle.test.ts` (nouveau)
- Migrations : aucune
- Dépendances : grappe partagée sous flock ; CLU-12 reste rouge tant que F1 n’est pas tranché : seul le réglage de détection peut le faire passer (jamais le seuil) ; DAT-03 : arrêt durable des répliques sans instabilité
- Preuve visée : règle CLU-21 déclenchée et rejouée ; mutation `synchronous_commit: local` détectée (INV-04) ; « privée de ses répliques, refuse de confirmer » (DAT-03) ; mutation `.tard` vers `.tot` détectée (AUT-15) ; deux répliques de l’API servant des requêtes sur souverain-controle-pg (CLU-18)

### A3 — Sites dynamiques : exemples des six modèles, migration d’application, publication et signature d’une image de locataire (vague 1)

- Exigences A couvertes : APP-10, APP-06, APP-05.
- Fichiers touchés : `modeles/techniques/*` (une application d’exemple par modèle : web-avec-base, php-mariadb, api-taches, temps-reel, media, donnees-sensibles), `tests/sites/modeles-dynamiques.test.ts`, `tests/grappe/modeles-dynamiques.test.ts`, nouveau `apps/api/src/outils/publier-image.ts` (pousse dans Zot et signe avec une clé d’essai, jamais une clé réelle), `apps/api/src/domaine/migration-application.ts` ; bloc minimal dans `applications.ts` pour remplacer le 501 de `migrer`
- Migrations : 0100 à 0104
- Dépendances : registre Zot de la grappe (essais T2-11) ; images de base via `mirror.gcr.io` ou `public.ecr.aws` ; constructeur Git (APP-03, décision MOA) NON inclus : la source `git` reste refusée ; binaire ffmpeg à figer (ADR) pour le modèle média
- Preuve visée : chaque modèle : construction de l’image, empreinte réelle dans le manifeste, déploiement, sauvegarde, restauration sur k3d (APP-10) ; migration de base précédée d’une sauvegarde puis retour arrière (APP-06)

### A4 — Panneau : écrans manquants et portail locataire (vague 1)

- Exigences A couvertes : ADM-05.
- Fichiers touchés : `apps/web/src/ecrans/*` (Données, Sauvegardes, Sécurité et audit, Clients d’accès, Services de l’écosystème, Autonomie, Support et abus, Facturation après fusion de h36), `apps/web/src/donnees/*`, `apps/web/src/messages.ts`, `tests/web/*`, `tests/e2e/*` ; portail locataire : nouvelle entrée `apps/web` ou paquet frère
- Migrations : aucune (les routes existent ; les routes manquantes sont listées au lot qui les crée)
- Dépendances : routes déjà au contrat : `/applications/{id}/backups`, `/audit`, `/services`, `/remediations`, `/egress/*`, `/changes` ; Facturation après h36 ; tests e2e avec Keycloak non rejouables ici (quay.io) : utiliser la construction de démonstration puis marquer « non vérifié » la session réelle
- Preuve visée : chaque écran du TDR §11.2 présent, accessible au clavier (axe), droits relus côté serveur ; sessions du realm locataires (D32, ADM-05) : « non vérifié » sans Keycloak

### A5 — Clients typés générés depuis le contrat (vague 1)

- Exigences A couvertes : API-01.
- Fichiers touchés : nouveau `contracts/clients/` (générateur, sortie versionnée), `tests/contracts/clients.test.ts` (fraîcheur : le contrat modifié sans régénération fait échouer) ; ne modifie PAS `openapi.yaml`
- Migrations : aucune
- Dépendances : aucune ; remplacer ensuite `apps/web/src/donnees/source-api.ts` écrit à la main par le client généré (au lot A4)
- Preuve visée : client TypeScript généré, compilé en mode strict, couvrant toutes les opérations, 400/409/422 déclarés par opération

### A6 — Tests d’étanchéité transverses (vague 1)

- Exigences A couvertes : INV-06, SEC-06, CLI-04, SEC-09.
- Fichiers touchés : `tests/securite/owasp-api.test.ts`, `tests/depot/une-technologie-par-fonction.test.ts`, `tests/e2e/activation-n0-n2.test.ts`, `docs/securite/reponse-incident.md`
- Migrations : aucune
- Dépendances : A6 ne modifie aucun test existant ; l’essai CLI-04 réutilise l’agent Go de `clients/agent` en conteneur
- Preuve visée : SEC-06 (injection, XSS, CSRF, contrôle d’accès) ; INV-06 (ADR/fonctions × versions.lock × manifestes) ; CLI-04 ; SEC-09 (procédure écrite puis exercice rejoué sur banc, compte rendu au gabarit existant)

### A7 — Miroirs hors ligne et prototypes de risque (vague 1)

- Exigences A couvertes : OBS-07, ENG-15.
- Fichiers touchés : `infra/socle/*`, `tests/socle/*`, `lab/prototypes/*`, `tests/depot/prototypes.test.ts`
- Migrations : aucune
- Dépendances : accès à codeberg.org (image Forgejo) refusé ici : proposer un ADR de remplacement plutôt que de contourner (ENG-01) ; bascule PostgreSQL sur k3d (`lab/prototypes/cnpg/bascule.sh`) ; Firefox et WebKit seulement si leur installation est possible
- Preuve visée : OBS-07 : paquets figés du socle depuis le miroir seul, mise à jour N vers N+1, exécution par empreinte, témoins d’intégrité npm et Go ; ENG-15 : prototype de bascule consigné

#### Vague 2 — après fusion des agents en cours (h32, h34, h35, h36) et un seul agent à la fois sur `openapi.yaml`

### A8 — Domaines : transferts et enregistrements (vague 2)

- Exigences A couvertes : DNS-07.
- Fichiers touchés : `apps/api/src/http/domaines.ts`, `apps/api/src/domaine/domaines.ts`, `contracts/openapi.yaml` (routes modifier et supprimer un enregistrement, événements de transfert), `tests/integration/domaines-http.test.ts` (ajouts seulement)
- Migrations : 0105 à 0107
- Dépendances : aucune décision bloquante : le « détenteur » du transfert est à définir dans le corps `Motif` du contrat (aujourd’hui sans partie) : proposer, ne pas décider
- Preuve visée : transfert par accord des deux parties et acte motivé d’office (DNS-07), renouvellement à la génération

### A9 — Seconde approbation du retrait d’un nœud et de la suppression d’une organisation (vague 2)

- Exigences A couvertes : CLU-05.
- Fichiers touchés : `apps/api/src/domaine/noeuds.ts`, `apps/api/src/domaine/organisations.ts`, route `.../actions/retirer/approuver`, `contracts/openapi.yaml`, tests
- Migrations : 0108 à 0110 (table `approbations_noeud` calquée sur 0046)
- Dépendances : décision A1 de `docs/suivi/decisions-moa-a-signer.md` : une proposition y est écrite ; écrire d’après elle, la marquer « en attente du MOA »
- Preuve visée : CLU-05 : retrait possible de bout en bout par l’API avec approbateur humain distinct

### A10 — Support, abus, état des services (vague 2)

- Exigences A couvertes : EXP-01, EXP-02, EXP-03, SVC-04.
- Fichiers touchés : nouveaux `apps/api/src/domaine/{support,abus}.ts`, `apps/api/src/http/support.ts`, `contracts/openapi.yaml`, `tests/integration/support.test.ts`, `tests/integration/abus.test.ts`
- Migrations : 0111 à 0117
- Dépendances : JUR-02 et JUR-10 (textes et procédure du juriste) ; le formulaire public est une route `@Publique` : à ajouter à la liste figée par `plateforme.test.ts` ; portail d’état hébergé hors région (SVC-04) = déploiement, « non vérifié »
- Preuve visée : accusé sous 4 h ouvrées et 24 h mesurés, retrait provisoire motivé, conservation des preuves, avertissement et recours

### A11 — Annuaire et identité des visiteurs (vague 2)

- Exigences A couvertes : SVC-01, SVC-02, SVC-03.
- Fichiers touchés : nouveaux `apps/api/src/domaine/annuaire.ts`, `infra/identite/realm-visiteurs.json`, `tests/integration/annuaire.test.ts`
- Migrations : 0118 à 0122
- Dépendances : T5-01 fusionné ; Keycloak (quay.io) inaccessible ici : l’annuaire est testable, l’identité des visiteurs « non vérifié » ; consentement à l’indexation
- Preuve visée : SVC-01 prouvée ; SVC-02 et SVC-03 écrites, preuve Keycloak différée

### A12 — Messagerie interne, courriel interne, appels, notifications (composants) (vague 2)

- Exigences A couvertes : SVC-05, SVC-06, SVC-07, SVC-08, SVC-09.
- Fichiers touchés : nouveaux `infra/services/{courriel,messagerie,appels,notifications}/`, `tests/integration/services-*.test.ts`, `versions.lock` (Stalwart, coturn, ntfy, serveur de chat : déjà listés, à vérifier)
- Migrations : 0123 à 0128
- Dépendances : images docker.io des quatre composants non disponibles via les miroirs autorisés : si elles restent inaccessibles, livrer les manifestes et configurations et écrire « non vérifié » ; ne pas ouvrir de relais externe (E-24, D7) ; SVC-10 (modems) exclue
- Preuve visée : courriel interne entre deux comptes sans sortie réseau, chat interne, appel local, notification UnifiedPush ; tous derrière le contrôle d’activation de T5-01

### A13 — Sauvegardes : volumes, objets, MariaDB, journaux, lot de reconstruction (vague 2)

- Exigences A couvertes : BAK-01, BAK-02, BAK-07, BAK-10, AUT-13, ENG-13, BAK-09.
- Fichiers touchés : `apps/api/src/domaine/sauvegardes-*.ts`, `apps/api/src/outils/sauvegardes-env.ts` (fichier partagé), `infra/reconstruction/*`, `tests/integration/sauvegardes-*.test.ts`
- Migrations : 0129 à 0134
- Dépendances : h32 fusionné (Longhorn, Garage, MariaDB) ; décision A2 (WAL : Barman Cloud ou ADR) pour BAK-02 et BAK-07 : écrire d’abord volumes, objets et MariaDB ; décision F8 pour le contenu du lot (AUT-13) ; BAK-09 après A11 et A12
- Preuve visée : restauration complète d’une application avec volumes, objets et base MariaDB sur k3d ; pipeline de version produisant le lot (ENG-13)

### A14 — Exécution de la scission de grappe PostgreSQL (vague 2)

- Exigences A couvertes : DAT-05.
- Fichiers touchés : `apps/api/src/domaine/grappes-postgresql.ts`, `infra/platform/cnpg/*`, `tests/grappe/postgresql-scission.test.ts`
- Migrations : 0135 à 0137
- Dépendances : h32 fusionné (placement et installateur CNPG, même répertoire) ; grappe partagée sous flock
- Preuve visée : une grappe atteignant un seuil est scindée, les bases déplacées sans perte d’écriture confirmée (INV-04)

#### Vague 3 — après une décision du MOA ou la fin de T4-07

### A15 — Îlot local et réplication entre régions (vague 3)

- Exigences A couvertes : CLI-31, CLI-32, CLI-33, CLI-34, CLU-19, DAT-19, PRF-03.
- Fichiers touchés : nouveaux `apps/api/src/domaine/{ilot,replication-regions}.ts`, `infra/platform/cnpg/replica-region.yaml`, `tests/grappe/ilot.test.ts`, `tests/grappe/replication-regions.test.ts`
- Migrations : 0138 à 0146
- Dépendances : T4-07 (h34, récepteur idempotent des écritures différées) fusionné ; CLU-05 (A9) pour le retrait ; limite fs.inotify de l’hôte (F12) : deux grappes simultanées impossibles ici, sinon « non vérifié » ; JUR-05 : garde de localisation avant toute copie, texte du juriste
- Preuve visée : copie asynchrone, retard mesuré et alerté, promotion manuelle isolée (CLU-02), îlot en lecture seule avec file d’écritures

### A16 — Coffre de clés de données (chiffrement des objets sensibles) (vague 3)

- Exigences A couvertes : DAT-14.
- Fichiers touchés : `apps/api/src/domaine/chiffrement-objets.ts`, `apps/api/src/domaine/depot-medias.ts`, `tests/integration/chiffrement-objets.test.ts`
- Migrations : 0147 à 0149
- Dépendances : décision MOA D8 : composant du coffre non choisi (ENG-01) ; sans elle, l’exigence DAT-14 reste ouverte
- Preuve visée : objets de classe sensible chiffrés avec clé par application, lecture refusée sans le coffre

#### Lot sans exigence A mais demandé par le MOA : installateur, rôles complémentaires (vague 2)

- Rôles absents de `infra/installation/roles/` (et de la branche h32) : supervision (Prometheus, Alertmanager, Alloy, Loki, Grafana), PKI (step-ca), site de sauvegarde (restic, rest-server, minuteries `infra/backup/*.timer`), antivirus (ClamAV), proxy de sortie (Squid), isolation gVisor (runsc) et Falco. Aucun mot-clé de ces composants dans `infra/installation/` (recherche faite).
- Fichiers : nouveaux `infra/installation/roles/{supervision,pki,sauvegarde-site,antivirus,proxy-sortie,isolation}.sh`, `infra/installation/inventaire.schema.json` (fichier modifié par h32 : attendre sa fusion), `tests/infra/installation-*.test.ts`. Pas de migration.
- Dépendances : fusion de h32 ; composants à figer dans `versions.lock` avec ADR (ENG-01) : gVisor, Falco, Squid, ffmpeg, age, rest-server, cosign (décisions B1 à B3) ; essais en conteneur Ubuntu 26.04 sans systemd, comme le rôle socle.
- Preuve visée : deux exécutions = même état, retour arrière, refus sans somme de contrôle ; toute exécution sur machine réelle : « non vérifié ».

#### Lot V — vérifications indépendantes (pas de code)

À lancer par le coordinateur avec des agents `verificateur` à contexte neuf, car ce sont elles qui font bouger `plan/statut.csv` (56 exigences B) : T2-11 (APP-01, APP-02, APP-06), T2-13 (APP-07, SEC-13, EXP-04), T2-14 (EXP-05), T2-15 (ADM-08), T2-10 (APP-15), T2-08/T2-09 (DAT-12, DAT-17), T3-03 et T3-04 (BAK-03, BAK-04, BAK-08), T3-05 (OBS-01, OBS-04 à OBS-06), T3-06 (OBS-11, OBS-12), T3-10 (AUT-09, AUT-11, AUT-12), T3-13 (SEC-04), T3-14 (ENG-09), T4-01 à T4-04 (CLI-01, 03, 05, 06, 07, 11 à 16, 18, 25, 29, INV-02, INV-03, INV-09), T5-01 (SVC-11 à SVC-13). T5-01 est livré et fusionné mais n’a pas de verdict.

#### Décisions du MOA qui débloquent le plus de code

A1 (approbation du retrait, lot A9) ; A2 (journaux WAL, lot A13) ; A7 (sauvegardes obligatoires en production) ; F1 (RTO de la classe Or, seul moyen de sortir CLU-12 du rouge) ; F16 (lieu d’exécution de l’orchestrateur, lot A1) ; D8/DAT-14 (coffre, lot A16) ; constructeur Git d’APP-03 ; D33 (modalités du pont courriel : domaine, machine, relais média, ADR des trois composants) ; B1 à B3 et les composants non figés (gVisor, Falco, Squid, ffmpeg).

## 4. Écarts entre le code livré et les thèmes de référence

Chaque ligne cite la source de référence puis ce que le dépôt contient. Classement par importance pour l’usage annoncé (héberger des sites dynamiques et des réseaux sociaux, envoyer du courrier, rester disponible).

### 4.1 Courriel vers l’extérieur (Gmail, Outlook) : impossible aujourd’hui

- Références : D7 (`docs/decisions/registre.md`) « toujours différé » ; D33 (directive du MOA du 2026-12-01) le remplace pour le seul pont ; `docs/errata/E-36.md` (« Aucun code du Bridge n’est écrit avant réponse ») ; TDR §2.3 (messagerie ouverte à l’Internet public hors périmètre tant que D7 n’est pas levée), SVC-07.
- Constat : T5-01 (h33) livre le proxy de sortie et le verrou. Le service `bridge` est refusé (`BRIDGE_LOCKED`, `BRIDGE_MODALITIES_MISSING` dans `apps/api/src/domaine/services-transverses.ts`) et la base interdit son état actif (migrations 0087-0088). `docs/exploitation/services-transverses.md` l. 19 : « Le courrier vers Gmail ou Outlook n’est donc PAS possible aujourd’hui ».
- Plus grave : le courriel INTERNE (SVC-07, Stalwart, ADR-48) n’est pas livré non plus : `modeles/services/courriel.md` écrit « le relais interne (Stalwart, ADR-48) n’est pas livré » ; `SMTP_URL` est un contrat de variable sans serveur derrière. Aucune boîte ne peut donc recevoir ni envoyer, même en interne.
- Réponse proposée (à décider par le MOA, ENG-11) : lever la clause « aucun code avant réponse » d’E-36 pour écrire le pont avec le domaine, la machine et le relais média en CONFIGURATION (aucune valeur réelle dans le dépôt), puis rejouer l’interopérabilité sur la machine du MOA. Les preuves 2 (échange réel avec un correspondant externe) et la délivrabilité (adresse IP de réputation, SPF, DKIM, DMARC, JUR-06) ne se font qu’avec un domaine et une machine réels : catégorie C.
- Cohérence avec « le lot 5 ne communique pas avec d’autres réseaux » : le socle interne reste sans sortie (essai `tests/integration/proxy-sortie-reseau.test.ts`, réseau interne sans route) ; la seule sortie est le proxy à liste d’autorisation, sans valeur par défaut.

### 4.2 Panneau d’administration incomplet et portail locataire absent

- Référence : TDR §11.2, treize écrans, ADM-05, D32 (« portail client non construit : écart à acter »).
- Constat : `apps/web/src/App.tsx` expose sept entrées (tableau, clients, extensions, applications, domaines, infrastructure, sessions). Absents : Données, Sauvegardes, Sécurité et audit (hors sessions), Clients d’accès, Services de l’écosystème, Facturation, Support et abus, Autonomie. Aucune exigence de `plan/exigences.csv` ne porte ces écrans : ils ne seront jamais « faits » sans lot dédié (lot A4). Le portail locataire n’existe pas.

### 4.3 Sites dynamiques et réseaux sociaux : les modèles sont des squelettes

- Références : TDR §2.2 (réseau social, vidéo, streaming…), APP-09, APP-10, APP-03, APP-05, APP-14.
- APP-10 : `modeles/techniques/web-avec-base.yaml` et les cinq autres portent une image d’exemple à empreinte nulle ; le commentaire dit « le déploiement réel d’un modèle non statique n’est PAS vérifié ». Seul le modèle statique passe déploiement, sauvegarde, restauration (`tests/grappe/sites-statiques.test.ts`).
- APP-03 : la source `git` est refusée (`SOURCE_GIT_NOT_VERIFIED`, `apps/api/src/domaine/source-deploiement.ts`) ; APP-05 : `apps/api/src/domaine/construction.ts` vérifie signature, SBOM, analyse mais ne construit rien ; aucun outil ni route ne permet à un locataire de pousser et faire signer une image (la plateforme refuse toute image non signée par le MOA, SEC-11). Une application dynamique n’est donc déployable que si le MOA signe lui-même son image.
- APP-14 : la classe `gvisor` est déclarée et sa règle d’admission prouvée, mais `runsc` n’est ni dans `versions.lock` ni installé par un rôle d’installation (recherche faite dans `infra/installation/` et la branche h32).
- Transcodage (APP-07) : `apps/api/src/domaine/file-transcodage.ts` livre la file et les arguments ; le processus ffmpeg est une porte injectée, et ffmpeg n’est pas dans `versions.lock` (ADR-41 le choisit).
- Temps réel : la route de passerelle du panneau ouvre le WebSocket ; aucun essai d’une application de locataire en temps réel (modèle `temps-reel`) derrière la passerelle n’a été repéré : non vérifié.
- Migration de schéma d’une application : `migrer` répond 501 après la sauvegarde (APP-06, coordination T3-03 h4 point 6).

### 4.4 Installateur d’administration : des rôles manquent

- Référence : demande du MOA (installer l’application sur les machines achetées), ENG-08, `docs/exploitation/installation.md`.
- Livré : rôles socle, serveur-controle, noeud-travail, dns, passerelle, identite, plateforme (`infra/installation/roles/`) ; en cours chez h32 : stockage-objets, stockage-blocs, bases-postgres, bases-mariadb, admission, registre-images, dhcp, installation multi-postes (`docs/exploitation/installation-multi-postes.md` sur la branche h32, non fusionné).
- Manquent : supervision, PKI (step-ca), site de sauvegarde (restic, ZFS, minuteries), antivirus, proxy de sortie, runsc et Falco, services du chapitre 18. Sans eux, les alertes, la sauvegarde hors site et les certificats ne s’installent pas par l’installateur (lot « rôles complémentaires », section 3).
- Écart de principe signalé par le MOA : « ne pas développer de matériel » est respecté (aucun pilote de matériel) ; mais deux choix de composant restent ouverts et bloquent l’installation de bout en bout : moteur de conteneurs des rôles dns, passerelle, identité (B7) et canal d’application de la configuration de la passerelle (coordination h29).

### 4.5 Partitionnement et réplication multi-postes

- Références : TDR §6.4 (une couche de réplication par donnée), §7.3, DAT-01 à DAT-05, CLU-09 ; demande du MOA (installateur sur plusieurs postes, bases partagées, reprise automatique vers une machine fonctionnelle).
- Couvert (code et essais sur k3d) : réplication synchrone PostgreSQL par quorum (DAT-03), Garage trois zones (DAT-09, fait), Longhorn (DAT-15, fait), bascule mesurée (`tests/grappe/tolerance-pannes.test.ts` : Argent 12–19 s, Bronze 72–80 s, instances Or 12–20 s).
- Écarts : (a) RTO de la base de la classe Or 40–51 s contre 30 s (CLU-12, essai rouge, décision F1) ; (b) la scission d’une grappe mutualisée n’est pas exécutée, seulement décidée (DAT-05, `infra/platform/cnpg/README.md` l. 31) ; (c) le retrait de la réplication synchrone n’est pas détecté par l’essai (INV-04, v31) ; (d) une seule réplique de l’opérateur CloudNativePG (F3) ; (e) Garage, Longhorn et MariaDB Galera sur plusieurs machines réelles : « non vérifié » ; (f) l’installateur ne partitionne ni ne formate jamais un disque (les points de montage sont préparés par le MOA, schéma d’inventaire de h32) : c’est conforme à la consigne, à écrire dans le guide d’achat ; (g) réplication entre RÉGIONS (CLU-19, DAT-19) : aucun code.

### 4.6 Autonomie : moteurs sans exécutants

- Références : TDR §19.2, §19.3 (AUT-06 à AUT-10), E-05, E-06.
- Constat : remédiation (`apps/api/src/domaine/remediation.ts`), délestage et démarrage à froid sont des moteurs prouvés avec des portes simulées. `SOUVERAIN_REMEDIATION_EXECUTANTS` est refusée tant qu’aucun exécutant n’est livré (h17) ; le délestage n’agit sur aucune grappe ; l’orchestrateur de démarrage à froid n’est appelé par aucun processus (coordination h23, point (3), et v35). Sur une panne réelle, la plateforme alerte mais n’agit pas.

### 4.7 Clients

- Références : TDR §14.3, D3 (« application navigateur intégrée (ADR-24) livrée en L4 »), D9.
- Livré : agent de bureau Go, paquets deb, rpm, msi, pkg préparé, outil de signature, accès N0 par la passerelle (T4-01 à T4-04, h30, h31). En cours : N3 et repli (h35), hors connexion (h34).
- Écarts : application Android non commencée (seul `assetlinks.json` est en cours chez h35) ; aucune étude iOS ou iPadOS (TDR §14.3 : « Étude puis lot ultérieur ») ; Go 1.24 dans `go.mod` faute d’accès à go.dev, à reconstruire sous 1.27.4 ; outils de paquetage `rpm`, `msitools`, `pkgbuild` non figés ; Windows, macOS, systemd-resolved réel, Firefox, WebKit, WebView : non vérifiés (coordination h30, h31).

### 4.8 Autres écarts relevés

- DAT-14 : le coffre de clés de données n’existe pas ; les objets sensibles ne sont chiffrés que par les disques (TDR §8.2 attend un chiffrement applicatif en plus).
- ADM-08 à ADM-09 et FIN-02 : la mesure s’appuie sur des valeurs sans source (C8) ; trafic hors passerelle, volumes persistants et bases non mesurés (coordination T2-15).
- Composants cités par les ADR et absents de `versions.lock` : age (B1), rest-server (B2), cosign (B3), Squid (ADR-49), ffmpeg (ADR-41), gVisor, syft, osv-scanner. ENG-01 interdit de les ajouter sans ADR approuvé.
- `docs/exploitation/mise-en-service-pilote.md` §0 écarts 3 et 4 est en partie périmé (routes `/domains` et dépôt d’archive sont livrés) : à rafraîchir par le même lot que l’installateur.

## 5. Ce qui ne nécessite PAS de machine et que personne n’a encore fait

Hors exigences déjà classées A ou B ci-dessus, et sans propriétaire connu :

1. Les huit écrans du panneau et le portail locataire (section 4.2) ; aucun ticket de `plan/tickets.csv` ne les porte : demander au coordinateur de créer le ticket (le plan est protégé : demande, pas édition).
2. Les rôles d’installation complémentaires (section 4.4) et le guide d’achat associé (disques non partitionnés par l’installateur, points de montage préparés par le MOA).
3. Un outil de publication et de signature d’image pour les locataires (section 4.3), indispensable aux sites dynamiques.
4. Un point de santé `GET /health` de l’API sans authentification (aujourd’hui sonde `tcpSocket`), les droits RBAC et volumes du compte de service du plan de contrôle, la contradiction `automountServiceAccountToken: false` du manifeste avec le moteur qui lit le jeton, et la fourniture de syft et osv-scanner dans l’image de l’API (coordination h28 (e) à (g)).
5. La mise à jour de la liste `ATTENDU` de `tests/integration/plateforme.test.ts` : le MOA a répondu « Oui, étendre » ; personne ne l’a encore faite ; h33 (`/egress`, `/services`), h36 (`/billing`) et d’autres lots ajoutent des routes : une seule modification après la fusion de tous, sans retirer ni affaiblir aucune assertion, avec un test temporaire sans Keycloak pour vérifier l’égalité exacte.
6. Brouillons que l’assistant peut rédiger et que seul un humain signe : conditions d’usage (JUR-02), procédure d’indisponibilité du MOA (CNT-03), revue de capacité (EXP-07), plan de réponse aux incidents (SEC-09 en A), gabarit de contrat (h36 le fait pour JUR-07), exercice annuel (CNT-04).
7. Rafraîchir `docs/exploitation/mise-en-service-pilote.md` et `docs/suivi/etat-reprise.md` (daté du 15 décembre, contient encore des défauts corrigés depuis).
8. Étude iOS et iPadOS (ADR), exigée par le TDR §14.3 mais portée par aucune exigence.
9. Vérifications indépendantes des 56 exigences B (lot V, section 3) : sans elles, `plan/statut.csv` ne progresse pas.

## 6. Pièges

### Tests rouges ou « non vérifié » par construction

- **CLU-12** : l’essai « CLU-12 : RTO de la classe Or » de `tests/grappe/tolerance-pannes.test.ts` est ROUGE (base 40–51 s contre 30 s). Il ne doit être ni assoupli ni retiré : seule une décision F1 (ADR) ou un réglage réel de détection le fait passer.
- **Hôte et `fs.inotify.max_user_instances`** (F12) : `tests/grappe/noeuds.test.ts` (T3-01) et `tests/grappe/quorum.test.ts` (T3-09) échouent avec « NON VÉRIFIÉ » quand une seconde grappe ne démarre pas ; cet échec est voulu (ENG-07), jamais un succès. Un lot qui exige deux grappes (A15) y est exposé.
- **Keycloak** : image `quay.io` inaccessible. Toute la suite qui utilise le `globalSetup` Keycloak est non rejouable ici (ADM-01 à ADM-05, PKI-06, `plateforme.test.ts`, `sessions.test.ts`, e2e). Utiliser `build/vitest.local.ts` qui retire seulement Keycloak ; ne jamais déclarer « fait » ce qui n’a tourné que sans lui.
- **`tests/socle`** : `codeberg.org` refusé (image Forgejo) ; OBS-07 non rejouable ; `make verifier` s’arrête sur `nightly.tlapl.us` (TLC) et `api.osv.dev` (osv-scanner).
- **SEC-12** : Falco charge ses règles mais ne détecte aucun événement réel dans ce banc (eBPF, CAP_SYS_RESOURCE).
- **`tests/integration/plateforme.test.ts` (ADM-01)** : la liste `ATTENDU` (l. 578) est en retard et l’égalité exacte n’a pas tourné depuis longtemps ; elle échouera dès qu’un exécutant Keycloak existera (section 5, point 5).
- Mutations non détectées connues : AUT-15 (`.tard` vers `.tot`), INV-04 (`synchronous_commit: local`) ; test « 25 Mio » de T2-05 instable (ECONNRESET, patch f1 de l’époque).
- Corrigés depuis les notes de coordination (ne plus les citer) : ADM-12 de `donnees.test.ts` (migration 0067, commit b11f28e) ; DNS-01 « extension codée en dur » (commit 0c09521) ; AUT-12 (d75c0d7).

### Fichiers et ressources partagés

- `apps/api/src/principal.ts` et `apps/api/src/http/serveur.ts` : câblages groupés, un agent à la fois, en bloc minimal ; vérifier `git log` avant d’éditer (h24 les a modifiés pour l’horloge et le quorum, h26, h27, h33 y ont ajouté une ligne).
- `contracts/openapi.yaml`, `contracts/souverain.schema.json` (bloc offline de h34), `versions.lock` (généré par `infra/versions/relever.py`, jamais à la main ; chaque composant nouveau exige un ADR) ; `apps/api/src/outils/sauvegardes-env.ts`.
- `plan/statut.csv`, `plan/exigences.csv`, `plan/tdr.sha256`, `Makefile`, `tools/trace.py`, `tools/reqlib.py`, `docs/tdr/**`, `.claude/**` : interdits aux agents ; `plan/statut.csv` est réservé au coordinateur après vérification indépendante.
- Migrations : une migration commitée ne se modifie jamais ; prochaine 0100 ; trous 0089 et 0094 ; ENG-09 (contraintes NOT VALID puis VALIDATE, pas de DROP TRIGGER/FUNCTION, SECURITY DEFINER avec search_path épinglé) ; la colonne « sans secret » (CHECK sans_secret) est exigée par ADM-12 sur toute table nouvelle.
- Grappe `souverain-grappe-essai` : interdit de la détruire, arrêter ou recréer ; essais sous `flock /tmp/grappe.lock` avec ressources préfixées par le code de l’agent, nettoyées. Docker Hub, quay.io, codeberg.org, go.dev, api.osv.dev, nightly.tlapl.us sont refusés ; utiliser `mirror.gcr.io/library/` ou `public.ecr.aws/docker/library/`.

### Pièges de lecture

- « a_faire » dans `plan/statut.csv` ne veut pas dire « rien d’écrit » (voir section 1) ; inversement un test qui cite l’identifiant ne prouve pas l’exigence : `tools/trace.py` ne conditionne « fait » qu’à l’existence d’un essai (`verification-2026-12-02.md`, dernier alinéa de T1-01 à T1-03).
- Les tests de cohérence lus sur fichiers (par exemple `tests/infra/materiel-locaux.test.ts`) ne prouvent aucun comportement matériel : INF-01 à INF-18, SEC-01 et INV-01 restent « non vérifié » même si un test les cite.
- Les valeurs « sans source » écrites par les agents (délais, quotas, seuils) sont listées dans `docs/suivi/coordination.md` (section « décisions en attente du MOA ») ; ne pas en ajouter silencieusement.
- `Approuvé par`, `Validé par`, `Ratifiée par` ne se remplissent jamais ; les errata sont « appliqués par délégation » (docs/errata/README.md).

