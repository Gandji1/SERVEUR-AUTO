# Registre des décisions du MOA

Décisions D1 à D14 du TDR (§25.3) et décisions nouvelles imposées par les errata du ticket T0-01.

**Statut commun** : prises par Claude Code par **délégation du MOA** du 2026-11-28 (« tu n'as pas besoin de
dépendre de quelqu'un »), appliquées dès maintenant, ratification attendue. La colonne « Ratifiée par » ne
se remplit que de la main du MOA. Une décision renversée est barrée, jamais effacée, et un erratum en
reprend les effets.

Les décisions qui engagent une dépense, un contrat, un nom public, un avis juridique ou une garde de clés
sont **préparées** ici mais **exécutées par un humain** (TDR §23.3, plan §9) : elles sont marquées « H ».

**Limite de la délégation** : une décision qui toucherait un invariant (INV-01 à INV-09), assouplirait un
seuil ou une cible chiffrée du TDR, ou ajouterait une dépendance externe (l. 286) n'est **jamais appliquée
par délégation** : elle est marquée « En attente du MOA » et la lecture la plus protectrice s'applique.

| N° | Objet | Décision | Motif | H | Ratifiée par |
|---|---|---|---|---|---|
| D1 | Extensions définitives | `.bni`, `.afriq`, `.zeta`, `.souverain` retenues (DNS-02 favorable au 2026-11-28) ; contrôle hebdomadaire (E-13) ; `.internal` pour l'interne | `preuves/DNS-02.md` | | |
| D2 | Domaines publics | Cinq domaines détenus en propre, renouvellement de 5 ans, deux bureaux d'enregistrement : amorçage principal et secondaire (AUT-16), identité, contenus, contenus des extensions alignées ; plus un domaine de contenus de secours (E-01) | E-01, E-03, AUT-16 | H | |
| D3 | Android | Passerelle N0 en référence ; application navigateur intégrée (ADR-24) livrée en L4 ; inscription du MOA au programme de vérification des développeurs (ADR-23), démarche lancée au jour 1 de L0 | E-10 (TST-42) | H | |
| D4 | Profil initial et budget | P1 avec trajectoire P2 ; charge admissible P1 ≤ 1/3 du total (E-27) ; passage en P2 quand la charge dépasse ce seuil ou à 200 applications actives | E-27 | H | |
| D5 | Sites physiques | Région mère + site de sauvegarde distinct, dans le même pays, doté d'un contrôle d'accès, d'une source de temps et d'une machine de socle (E-25) ; deux lieux de coffre | E-25, JUR-05 | H | |
| D6 | Passerelle sans installation | Activée par défaut (décision du TDR) ; une origine par site sur un domaine de contenus inscrit à la PSL (E-01) | E-01 | | |
| D7 | Courriel vers l'extérieur | Toujours différé ; comptes sans courriel externe (E-24) — **remplacée pour le seul Bridge d'interopérabilité par D33** (directive du MOA du 2026-12-01) ; reste en vigueur pour Stalwart et les boîtes internes | E-24, D33 | | |
| D8 | Données de santé | Interdites jusqu'à JUR-04 attesté par un avis juridique écrit ; la classe Or reste disponible pour les autres données | JUR-04 | H | |
| D9 | Installation silencieuse | Refusée pour les visiteurs ; permise seulement pour une flotte administrée (CLI-26), pays par pays selon JUR-11 | INV-03 | | |
| D10 | Messagerie interne | Incluse ; modération sur signalement (E-11) ; ouverture externe différée | E-11 | | |
| D11 | Facturation | Incluse ; encaissement en ligne optionnel (FIN-04) désactivé en V2.1 ; série de numérotation par région (E-35) | M6 | | |
| D12 | Extensions alignées | `.nete` et `.orga` seulement ; `.come` exclue (E-12) ; garde-fous DNS-18 et DNS-19 (E-07, E-21) ; N0 autorisé sur un domaine de contenus séparé (E-03) | E-12, E-03 | | |
| D13 | Groupe électrogène | Dès P2 (INF-14) ; option en P1 selon le bilan mesuré (E-08) | E-08 | H | |
| D14 | Hors connexion par défaut | `aucun` ; niveau `A` réservé aux applications qui utilisent le SDK de synchronisation ; niveau `N` réservé aux appareils N2 (E-23) | E-16, E-23 | | |
| D15 | Libellé de la proposition N2 | « Installer l'accès direct SouverainNet pour une navigation plus rapide ? [Oui] [Plus tard] » ; message de CLI-01 réservé au blocage | E-02 | | |
| D16 | Identité | Keycloak, fournisseur unique, trois realms, émetteur public unique (E-31) | INV-06 | | |
| D17 | Adresses des noms souverains | Uniquement des adresses du MOA ; aucune adresse hors centrale | E-14, INV-01 | | |
| D18 | Web Push | ~~Conservé comme transport de repli~~ — renversée le 2026-11-28 après vérification indépendante (contredisait INV-01, qui prime, l. 365) : **Web Push retiré** ; ntfy/UnifiedPush seul transport (ADR-53) | E-19 | | |
| D18b | Portée d'INV-01 face au §2.5 | **Décidée par le MOA (message du 2026-11-28 : « miser sur ce qui est bon, extensible et évolutif »)** : lecture protectrice d'E-19 point 5 retenue — un tiers n'intervient que comme transport de trafic chiffré de bout en bout ou pour l'amorçage public listé au §2.5, sans jamais détenir de données en clair ni de clé ; toute nouvelle dépendance exige une décision écrite (l. 286) | E-19 | | |
| D19 | Disjoncteur | Domaine de panne pour unité ; réarmement manuel | E-05 | | |
| D20 | Commutateurs (INF-11) | Deux commutateurs par plan physique, réseaux logiques en VLAN | E-08 | H | |
| D21 | Socle | Déverrouillage par TPM seul dans une baie fermée à détection d'ouverture ; risque résiduel écrit | E-04 | | |
| D22 | Démarrage à froid | Chronomètre au passage de l'énergie au-dessus du seuil d'INF-10 ; Or et plan de contrôle d'abord | E-06 | | |
| D23 | Reconstruction en 24 h | **Décidée par le MOA (message du 2026-11-28)** : option la plus robuste — données **comprises** dans les 24 h, restaurées depuis la copie déconnectée locale de BAK-05 (4 générations, deux lieux dont un sur le site), lot de reconstruction et données dimensionnés pour croître région par région | E-25 | | |
| D24 | Sauvegarde : capacité et liaison | Hypothèse de 85 To bruts pour 10 To ; liaison ≥ 1 Gbit/s ; amorçage par transport physique chiffré | E-25 | H | |
| D25 | Liaisons Internet | Deux liaisons ≥ 1 Gbit/s chez deux opérateurs par région | E-35 | H | |
| D26 | Essais longs | Banc réservé ; porte conditionnelle de L4 pour l'îlot (TST-44) | E-10 | H | |
| D27 | Effectifs d'essais (plan §1.1) | Adoptés tels que proposés : 30 (arrêt brutal réel), 100 (restauration, bascule), 299 (perte de nœud sous écritures), 1 000 (réservations concurrentes) | Plan §1.1 | | |
| D28 | Appels de groupe | Hors V2.1 au-delà de 4 participants (ADR-51) | E-33 | | |
| D29 | Mutation (plan §6) | Seuil ≥ 80 % de mutants tués sur le domaine critique | Plan §6 | | |
| D30 | Régression de performance (plan §8.3) | Échec si le 95e centile se dégrade de plus de 10 % avec intervalles disjoints | Plan §8.3 | | |

## Décisions techniques prises par délégation (2026-11-30) — ratification du MOA attendue

| N° | Sujet | Décision | Source | Approuvé par | Date |
|---|---|---|---|---|---|
| D31 | Lecture d'E-32 §5 (verrouillage) | Temporisation par couple (compte résolu par Keycloak, ou identifiant saisi normalisé comme Keycloak — trim, sans casse — s'il n'existe pas ; adresse IPv4, ou /64 en IPv6 ; une seule tentative en vol par couple, compteurs du compte réservés atomiquement) : après 5 échecs, attente de 2 s doublée à chaque échec, plafonnée à 15 min. Si des échecs viennent d'au moins 3 adresses en 15 min, le compte est « sous attaque » jusqu'à 15 min après le dernier échec constatant ces 3 adresses : une adresse y est bloquée si elle a elle-même échoué 3 fois, ou si le compte a cumulé 10 échecs et qu'elle en a au moins un (contre la rotation d'adresses) ; une adresse sans échec reste admise, et le second facteur reste exigé. Mot de passe direct refusé sur tout le realm (flux `deny-access`). X-Forwarded-For lu seulement depuis les mandataires de confiance (`infra/identite/keycloak.conf` ; branchement au déploiement réel : non vérifié, T1-05 ; une liste vide doit y être refusée au démarrage). Réalisé par une extension Keycloak (`infra/identite/extension`), la protection native par compte étant désactivée. Limite connue : un titulaire qui a échoué depuis son adresse pendant une attaque ayant atteint le plafond attend la fin de l'attaque (15 min). | E-32, ADM-03, ADM-04 ; tests/integration/verrouillage.test.ts, tests/depot/identite.test.ts (essais Java) | | |
| D32 | Lecture d'ADM-05 « liste et révocation des sessions » | Chaque compte liste et révoque ses propres sessions (`session.gerer`, portée propre) ; le super-administrateur liste et révoque celles de tout compte de la plateforme (`session.administrer`, TDR §11.2 « Sécurité et audit : comptes, rôles, sessions »). L'inactivité de 15 min s'applique à toute session du panneau de la plateforme. Les sessions du realm « locataires » (portail client) relèvent du portail, non construit à ce stade : écart à acter, non vérifié. | ADM-05 ; tests/integration/sessions.test.ts | | |
| D33 | Interopérabilité externe (Bridge L5) | **Décidée par le MOA (directive du 2026-12-01)** : remplace D7 **pour le seul service Bridge** — alias externe par boîte, réécriture des en-têtes avec `X-Souverain-Origin`, réponses routées vers la boîte interne, file persistante sortante (M4) ; lien invité temporaire N0 pour le chat ; salle d'appel éphémère par relais média externe. Le socle interne (T5-03, T5-04) garde sa preuve « aucun relais vers l'extérieur » ; ADR-48 reste vrai dans son périmètre. Le relais n'existe que dans le Bridge, service isolé derrière le proxy de sortie (T5-01), à quotas stricts et journalisation de tout sortant. **Modalités en attente du MOA** (dépendance externe, l. 286, jamais appliquée par délégation) : domaine réel du relais de courriel et sa machine (INV-01), fournisseur ou machine du relais média, ADR des trois composants du pont. Preuves : Internet coupé, 100 % des courriels, chats et appels internes fonctionnent ; échange bidirectionnel réussi (courriel, chat, appel). Signature attendue. | E-36 ; SVC-06, SVC-07, SVC-11, SVC-12 ; INV-01, INV-04, INV-06 ; JUR-06 | H | |

## Décisions prises par délégation du MOA (message du 2026-12-07 : « adopte la meilleure option ») — ratification attendue

| N° | Sujet | Décision | Source | Approuvé par | Date |
|---|---|---|---|---|---|
| D34 | DNS-01 et DNS-02 : une seule logique de création des extensions | La liste signée (Ed25519, clés de confiance multiples) est la seule source d'autorisation : la création unitaire par le super-administrateur (`POST /extensions`, contrôles de DNS-02) refuse toute extension absente de la dernière liste signée chargée. | DNS-01, E-12 | | |
| D35 | SEC-11 : admission des charges | ~~Politique d'admission native de Kubernetes (ValidatingAdmissionPolicy), déjà posée et éprouvée, retenue à la place de Kyverno (moins de composants, une technologie par fonction, INV-06). La vérification de signature des images (cosign) reste exigée et sera faite par le même point d'admission. ADR-32 est amendé en ce sens.~~ — renversée le 2026-12-14 par D39 (délégation du MOA, session T2-10) : **retour à Kyverno** (ADR-32, E-06, E-19, E-28) ; la politique native ne peut pas vérifier une signature cosign | SEC-11, ADR-32 | | |
| D36 | E-15 §3 : CNAME d'autrui visant un nom | Désactivés seulement quand le nom cesse de résoudre pour son détenteur — états dont la machine `contracts/machines/nom.json` déclare `resolution` autre que `oui` (seule source) — ou change de détenteur. Réactivés quand le nom résout de nouveau chez le même détenteur ; jamais après un changement de détenteur. ACTIF, EXPIRATION_PROCHE, GRACE et TRANSFERT_EN_ATTENTE (le nom résout encore) ne désactivent rien. | E-15 | | |
| D37 | E-15 §4 : fin du blocage pour abus | Un nom débloqué passe en revue (état REVUE) ; seule une décision motivée d'un super-administrateur le rend à la quarantaine. | E-15 | | |
| D38 | DNS-07 : découpage entre lots | Accord des deux parties et acte d'office : T2-01. Renouvellement des certificats au changement de génération : T2-04 (L2). Renouvellement des accès (origine N0 `--g<n>`, Clear-Site-Data, courriel, OIDC) : T4-02, T5-02, T5-03. DNS-07 n'est « faite » qu'une fois les trois parties prouvées. | DNS-07, E-15 | | |

## Décisions prises par délégation du MOA (message du 2026-12-14, ticket T2-10 : « la décision est SEC-11, je t'autorise à faire ce qui est bon en tenant compte de l'évolution prévue ») — ratification attendue

| N° | Sujet | Décision | Source | Approuvé par | Date |
|---|---|---|---|---|---|
| D39 | SEC-11 : admission des charges — renverse D35 | **Kyverno (v1.20.0, images figées par empreinte dans `versions.lock`) est l'unique technologie d'admission des charges de locataires** (ADR-32, E-06 « admission (Kyverno) », E-19, E-28 §3-4 le disent ; D35 était la seule exception). Motif : D35 admettait que la politique native « vérifierait aussi les signatures cosign », ce que CEL ne peut pas faire, alors que SEC-11 exige « toute image signée, refusée sinon » à l'admission. La ValidatingAdmissionPolicy des locataires est retirée, ses règles sont migrées en politiques Kyverno (échec fermé : `failurePolicy: Fail`, `validationActions: [Deny]`) ; vérification cosign contre les clés publiques du MOA fournies en configuration (ConfigMap, jamais de clé privée dans le dépôt), sans Rekor ni Fulcio publics (E-19) ; le webhook ne couvre que les espaces de locataires (jamais `kyverno` ni `kube-system`) ; seule l'autorité interne est de confiance pour le registre Zot ; aucun cache de vérification (un retrait de clé est immédiat). ADR-32 est confirmé tel qu'écrit au TDR (« Kyverno + cosign ») : l'amendement annoncé par D35 est caduc. **Reste hors de ce ticket** : les deux politiques natives de la grappe (`infra/grappe/admission-noeuds.yaml`, CLU-04, et `identites-revoquees.yaml`, CLU-08) sont des ValidatingAdmissionPolicy sur d'autres objets que les charges ; les porter dans Kyverno (INV-06 : une technologie d'admission) est à décider par le MOA, elles ne sont pas touchées. Kyverno 1.20 n'accepte plus les `ClusterPolicy` héritées : les règles sont en `ValidatingPolicy` (CEL) et `ImageValidatingPolicy` (`policies.kyverno.io/v1`). Constat : l'arrêt propre de tous les réplicas d'admission fait retirer ses webhooks par Kyverno (admission ouverte tant qu'il est arrêté) ; l'échec fermé vaut pour un webhook enregistré mais injoignable — alerte et droits d'arrêt à trancher par le MOA. | SEC-11, E-28, ADR-32, INV-06 ; tests/grappe/admission.test.ts, tests/infra/admission-kyverno.test.ts | | |
