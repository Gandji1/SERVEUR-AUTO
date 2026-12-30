# Guide de l'administrateur : installer, exploiter, maintenir

Ce guide s'adresse à vous, administrateur de la plateforme (et super-administrateur). Il dit quoi faire, dans quel ordre, et ce qui n'est **pas encore fait ou pas vérifié**. Il ne remplace pas les documents du dépôt : il les résume et renvoie vers eux.

Les captures d'écran viennent de données d'exemple fictives. Les commandes utilisent des valeurs de documentation : remplacez-les par les vôtres, sans jamais les écrire dans le dépôt.

> **Règle d'or** : l'installateur ne touche jamais à une machine qui n'est pas la vôtre, ne génère aucune clé racine et ne contient aucun secret. Les secrets se posent sur la machine, hors dépôt.

## 1. Les deux installateurs

Deux archives, construites depuis le dépôt dans le dossier `build/livraison/` :

| Archive | Pour qui | Contenu |
| --- | --- | --- |
| `souverainnet-administration-<version>.tar.gz` | vous | la plateforme : console, API, rôles d'infrastructure, manifestes, migrations, documentation, inventaires d'exemple |
| `souverainnet-client-<version>.tar.gz` | vous (poste de signature) et les postes à équiper | agent de bureau (Linux, Windows, macOS), outil de signature, paquets d'essai, repli, accès sans installation |

Construire : `bash infra/livraison/construire.sh`. Deux constructions du même commit donnent les mêmes octets. Chaque archive porte `SHA256SUMS` et `MANIFESTE`.

Guide détaillé : `docs/exploitation/livraison.md`.

## 2. Poser l'installateur d'administration

### Sur une machine

Prérequis : Ubuntu 26.04 x86_64, accès `sudo`, `python3` et `python3-yaml`.

```
tar xzf souverainnet-administration-<version>.tar.gz
cd souverainnet-administration-<version>
./installer somme
cp exemples/inventaire.exemple.yaml inventaire.yaml
./installer valider inventaire.yaml
./installer simuler inventaire.yaml --machine <nom>
sudo ./installer poser inventaire.yaml --machine <nom>
./installer verifier inventaire.yaml --machine <nom>
```

Dans l'ordre :

1. `somme` vérifie que l'archive est intacte. Un octet changé : refus, code 5.
2. L'**inventaire** est votre fichier de valeurs (domaine, adresses, machines, images). Copiez l'exemple, remplacez les valeurs. Il reste hors dépôt et sans secret.
3. `valider` contrôle l'inventaire.
4. **Toujours simuler d'abord** : `simuler` affiche ce qui serait fait, ne change rien et n'utilise pas le réseau.
5. `poser` installe pour de vrai. Il est reprenable (une installation interrompue repart à l'étape inachevée) et idempotent (deux passages donnent le même état).
6. `verifier` rend OK, ECHEC ou IGNORÉ pour chaque sonde. **Une sonde ignorée n'est pas une preuve.**

`./installer preflight inventaire.yaml --machine <nom>` contrôle la machine seule. Avec `--laboratoire`, les seuils sont abaissés pour un essai et le verdict le dit.

Désinstaller : `sudo ./installer desinstaller inventaire.yaml --role <rôle> --simuler`, puis sans `--simuler`. Secrets, données et paquets sont gardés.

### Sur plusieurs postes avec bascule automatique

Même archive et **même inventaire** sur chaque poste (modèle : `exemples/inventaire.exemple-multipostes.yaml`, neuf machines, trois zones). Le validateur refuse un placement sur une seule machine, sous le quorum ou sur moins de trois zones. L'ordre est imposé par l'installateur : socles, serveurs de contrôle, `dns`, `passerelle`, nœuds de travail, puis les rôles de données, `admission` et `plateforme`. Chaque poste lance `valider`, `simuler`, `poser`, `verifier`. Détail : `docs/exploitation/installation-multi-postes.md`.

### Ce que vous fournissez avant le jour J

Le domaine d'amorçage et les adresses (dans l'inventaire), les machines, un registre d'images interne, les images de l'API, du panneau et de la passerelle construites chez vous (`infra/images/construire.sh`, `infra/passerelle/construire.sh`), l'extension d'identité, les variables de l'API, les clés et certificats posés dans `/etc/souverain/secrets/`. Tout est listé dans `docs/exploitation/reglages.md`, point de départ unique.

### Ajouter un appareil comme espace de stockage : Android, Linux, Windows ou Mac (facultatif)

Un appareil **du MOA** (téléphone, ordinateur portable ou de bureau) peut stocker des données de la plateforme. Ce n'est pas un nouveau type de stockage : c'est un nœud de plus de la couche d'objets (Garage), avec sa zone, une capacité déclarée et un dossier choisi. Il ne porte ni k3s ni base de données, et il **s'ajoute** aux trois copies sur trois zones de serveurs sans les remplacer.

| Appareil | Fichier de l'archive d'administration | Ce qu'il faut déjà avoir |
|---|---|---|
| Android | `installer-android.sh` | Termux à jour, accès au stockage, carte mémoire |
| Linux | `installer-noeud-linux.sh` | rien d'autre (sans super-utilisateur si possible) |
| Windows | `installer-noeud-windows.ps1` | WSL2 et la distribution de l'inventaire |
| Mac | `installer-noeud-macos.sh` | Colima (et Lima), installés par vous |

1. Décrire l'appareil dans l'inventaire (rôle de l'appareil, dossier de données, capacité déclarée, zone) puis valider l'inventaire.
2. Produire la fiche de l'appareil et déposer le secret de la grappe (fourni par vous, jamais généré par l'installateur).
3. Lancer, dans l'ordre : `controler`, `simuler`, `poser`, `verifier`. Rejouer `poser` ne change rien.
4. Pour retirer l'appareil : `desinstaller` (les données restent) ; `--retirer-de-la-grappe` d'abord, pour que les données soient recopiées ailleurs.

L'installateur **refuse** si l'architecture n'est pas prise en charge, si le dossier est absent ou celui du système, si la capacité dépasse l'espace libre, si WSL2 ou Colima est absent (il donne alors la commande à lancer), ou tant que vous n'avez pas figé la somme du binaire Garage dans `versions.lock`. Un portable qui s'endort ou un disque débranché est un nœud absent : la réplication le tolère, mais ne comptez jamais sur un seul appareil. **NON VÉRIFIÉ sur un vrai Windows, un vrai Mac, un vrai Android et sur arm64 : la logique est essayée par simulation, et la jonction à une vraie grappe Garage a été essayée.** Détail : `docs/exploitation/noeuds-stockage-appareils.md` et `docs/exploitation/noeud-stockage-android.md`.

### Ajouter une machine à la grille en service

Quand une machine de plus doit rejoindre la grille (nouvelle machine, nouveau téléphone à grand stockage), on n'y recopie pas l'inventaire complet des autres : on lui donne un **code de jonction**. Le code ne contient aucun secret ; la part secrète se remet à part, par fichier.

1. Sur un serveur de contrôle : `./installer jeton-jonction --zone <zone> --roles noeud-travail,stockage-objets --inventaire inventaire.yaml`. Le code s'affiche ; le fichier de secrets est écrit avec les droits 0600. La commande refuse d'avance ce qui affaiblirait la grille.
2. Sur la nouvelle machine : écrire la fiche (`fiche-machine.exemple.yaml`), puis `./installer joindre <code> --fiche fiche.yaml --secret-depuis <fichier de secrets> --simuler`, puis sans `--simuler`.
3. Approuver le nœud (empreinte), puis sur le serveur de contrôle : `./installer admettre-machine <nom> --fiche fiche.yaml`.
4. Contrôler avec `./installer machines`. Pour retirer une machine : `./installer retirer-machine <nom> --simuler`, puis sans `--simuler` ; le retrait attend la recopie des données et refuse de passer sous trois copies.

Les trois premières machines (trois zones) se posent avec l'inventaire complet ; les téléphones restent minoritaires. **NON VÉRIFIÉ** sur une grille réelle et à l'échelle de centaines de machines. Détail : `docs/exploitation/ajouter-une-machine.md`.

### Vérifier que tout marche

`./installer verifier` puis la recette de mise en service : `docs/exploitation/mise-en-service-pilote.md`.

## 3. Ouvrir la console et créer une organisation

La console est l'application web d'administration (`index.html`). Ses écrans : « Tableau de bord », « Clients », « Extensions », « Applications », « Domaines », « Infrastructure », « Données », « Sauvegardes », « Sécurité et audit », « Logiciels d’accès », « Services de l’écosystème », « Facturation », « Support et abus », « Autonomie », « Maintenance », « Mes sessions ».

**Créer une organisation (un client).**

1. Ouvrez « Clients ».
2. Remplissez « Nom » et « Identifiant » dans « Nouveau client ».
3. Cliquez sur « Créer le client ».

**Ouvrir la console.** Il n'y a rien à installer sur votre poste : la console est une page web. Depuis le poste qui a le kubeconfig de la grappe, lancez `./installer acces-admin` : la commande vérifie la santé du panneau et de l'API, ouvre un tunnel local et affiche l'adresse à ouvrir (`http://127.0.0.1:8443/` par défaut). Elle n'expose rien et se ferme avec Ctrl+C. Si le MOA a décidé une exposition durable à un réseau d'administration (bloc `acces_admin` de l'inventaire), la console est à `https://admin.<domaine>/`, pour ce seul réseau. Si Keycloak est indisponible, le compte de secours scellé existe (`docs/securite/secours.md`). Détail, limites et ce qui n'est pas vérifié : `docs/exploitation/acces-administrateur.md`.

**Créer son jeton d'accès.** Le jeton donne accès au portail du client. Une seule commande crée le client et son jeton : `./installer creer-client boutique-a "Boutique A"`. Elle affiche l'identifiant de l'organisation et le jeton **une seule fois**, sur votre terminal (rien n'est écrit sur le poste, une sortie redirigée est refusée). Les portées par défaut sont minimales : Applications, Sauvegardes, Données, rien d'administratif ; la durée est de 90 jours (366 au plus, option `--jours`). Transmettez la valeur au client par un canal sûr. Elle est révocable à tout instant par la route `…/actions/revoquer`. Un écran de gestion des jetons dans « Clients » n'existe pas encore : sa description est dans `docs/exploitation/acces-administrateur.md` §6. L'adresse du portail que vous donnez au client est une décision du MOA, non tranchée.

**Attribuer un domaine.**

1. Ouvrez « Domaines ».
2. Choisissez le client, saisissez l'étiquette et l'extension.
3. Cliquez sur « Vérifier la disponibilité », puis sur « Réserver ».
4. Sur la ligne du nom, cliquez sur « Attribuer ». Le bouton « Libérer » apparaît ensuite.
5. Les adresses techniques se gèrent avec « Enregistrements ».

![Écran Domaines](captures/console-02-domaines.png)

Une extension (par exemple celle d'un pays) est créée par le super-administrateur dans « Extensions ». Elle est vérifiée contre la racine publique d'Internet : une collision est interdite.

## 4. Les écrans de la console

Chaque écran parle aux vraies routes de l'API. Le serveur applique à chaque requête la table des droits (`contracts/droits.yaml`). Un refus est affiché « Votre rôle ne permet pas cette action. »

| Écran | À quoi il sert |
| --- | --- |
| « Applications » | liste des applications d'un client (par jeton), cycle de vie : arrêter, redémarrer, revenir en arrière |
| « Domaines » | réserver, attribuer, libérer un nom ; enregistrements techniques |
| « Données » | relevé de consommation d'un client, export CSV |
| « Sauvegardes » | lister, restaurer, télécharger chiffré une sauvegarde ; exercice de perte de site |
| « Infrastructure » | nœuds, jetons d'inscription de machines |
| « Sécurité et audit » | journal d'audit, vérification de la chaîne, rôles et droits, sessions |
| « Services de l’écosystème » | services transverses, règles de sortie réseau |
| « Facturation » | relevés, plans et factures |
| « Autonomie » | changements : évaluer, essayer, approuver (par un autre humain), déclencher |
| « Maintenance » | tableau d'état, fenêtres, tâches, diagnostic, postes d'amélioration |

![Applications d'un client dans la console](captures/console-01-applications.png)

![Journal d'audit, chaîne vérifiée](captures/console-03-securite-audit.png)

![Sauvegardes](captures/console-05-sauvegardes.png)

**Ce que les écrans ne font pas encore** : journaux, métriques et variables d'application, transferts de domaine, planification manuelle des sauvegardes, comptes et second facteur, publication des versions du logiciel d'accès, tickets de support et d'abus. La liste exacte est dans `docs/exploitation/console.md`.

Les écrans « Applications » et « Données » demandent l'identifiant de l'organisation et un jeton, parce que les routes d'application ne servent que ces jetons.

## 5. Activer ou désactiver le hors connexion pour une application existante

Le client peut choisir que son site s'ouvre sans Internet après une première visite en ligne. Quatre niveaux : aucun (par défaut), lecture seule (L), lecture et écritures différées (A), niveau N (comme A ; l'îlot local sans Internet n'est pas livré).

**État actuel dans cette version.** Le choix se déclare dans le manifeste de l'application, bloc `spec.offline` (`level`, `routes`, `quotaMb`, `syncSdk`). Retirer le bloc désactive le hors connexion. Les routes de service (service worker, politique, écritures différées) sont fournies par la plateforme, sans code à écrire. Détail : `docs/exploitation/hors-connexion.md`.

**Où le choix se fait.**

- **Client (portail)** : cadre « Utilisation hors connexion Internet » de l'onglet « Déposer du code » : case « Le site peut s’ouvrir sans Internet » (décochée par défaut), « Niveau », pages et espace maximal (voir le guide du client).
- **Console, écran Applications** : « Hors connexion Internet d’une application » affiche le choix actuel et le modifie, avec une confirmation et une ligne au journal d'audit (avant et après). Route : `GET` et `PUT /applications/{id}/hors-connexion`.
- **Ligne de commande** : `souverain-agent publier --hors-connexion=desactive|lecture|lecture_ecriture_differee --hors-connexion-routes=/a,/b/* --hors-connexion-quota-mo=N`.
- **Valeurs** : `desactive` (défaut), `lecture`, `lecture_ecriture_differee` ; `ilot_local` est refusé (501, non livré). Pages absentes : tout le site pour un site statique ; sinon la liste est obligatoire.

La plateforme enregistre elle-même le service worker dans les pages d'un site statique quand le choix est actif (aucun code à écrire pour le client) et le retire quand il est désactivé. **Non fait** : pour un site dynamique, la plateforme n'ajoute pas la balise (changement de composant, décision du MOA) ; le site ajoute `<script src="/_souverain/hors-connexion.js" defer data-souverain-hc="auto"></script>`. Détail : `docs/exploitation/hors-connexion-au-deploiement.md`.

![Interrupteur hors connexion dans le portail](captures/portail-09-hors-connexion.png)

## 6. Maintenance

Ouvrez « Maintenance ». Une page lit l'état de la plateforme : versions déployées, nœuds, tâches en échec ou bloquées, constructions, alertes ouvertes, dernière sauvegarde réussie, dernier essai de restauration, certificats proches de l'échéance, quotas, fenêtres actives ou à venir.

![Écran Maintenance](captures/console-04-maintenance.png)

**Opérations guidées.** Chaque opération demande un motif (« Motif (journalisé) »), une case « Je confirme cette opération », puis « Exécuter ». Elle est écrite au journal d'audit scellé avec votre identité. Elles sont : isoler, vidanger ou remettre en service un nœud ; relancer une tâche en échec ; reprendre la file des tâches en échec ; redémarrer un service ; « Réarmer le disjoncteur ».

**Fenêtres de maintenance.** Section « Fenêtres de maintenance planifiées » : donnez un titre, un début et une fin (7 jours au plus), choisissez d'afficher la page de maintenance sur les sites et de suspendre les alertes de niveau « alerte », puis cliquez sur « Planifier la fenêtre ». Les erreurs graves passent toujours. Une fenêtre ne se modifie pas : on l'annule avec « Annuler la fenêtre ».

**Diagnostic.** « Télécharger le paquet de diagnostic » produit un fichier JSON daté, avec une empreinte, **sans aucun secret** (champs en liste blanche, jetons et clés masqués). Cochez « Masquer les adresses IP privées (recommandé avant tout partage) » avant de l'envoyer à quelqu'un.

**Procédures.** La section « Procédures par situation » renvoie, pour chaque cas (nœud injoignable, restauration, renouvellement de clés, disque, site indisponible…), au document du dépôt et à ce qu'il faut vérifier avant d'agir.

Guide complet : `docs/exploitation/back-office-maintenance.md`.

## 7. Autoriser un poste d'amélioration pour une IA

Vous pouvez laisser un assistant (Claude Code ou une autre IA) **proposer** des améliorations, sous contrôle. Il ne peut rien appliquer.

1. Dans « Maintenance », section « Postes d’amélioration (jetons à portée réduite) », saisissez le nom du poste, les portées (lire l'état et le diagnostic, déposer une proposition) et une durée courte (24 h par défaut, 7 jours au plus).
2. Cliquez sur « Créer le jeton ». **Copiez-le tout de suite** : il ne sera plus affiché.
3. Déposez-le sur le poste dans un fichier en mode 0600, hors de la copie du dépôt.
4. L'assistant lit un diagnostic sans secret, travaille sur une branche, passe les portes de test, puis dépose une **proposition**.
5. La proposition apparaît dans « Propositions des postes d’amélioration » et dans « Autonomie » : un humain évalue, fait essayer, **un autre humain approuve**, un humain déclenche.
6. Révoquez le jeton en fin de séance avec « Révoquer ».

Ce que le jeton ne peut pas faire (essais exécutés) : approuver, appliquer, toucher aux clés ou aux secrets, ou servir sur une autre route. Il est refusé partout ailleurs.

Guide du poste : `docs/exploitation/maintenance-assistee-par-ia.md`. **Non vérifié** : le comportement d'un assistant réel (aucun essai avec un modèle) ; les scripts et l'API sont essayés, pas les décisions de l'assistant.

## 8. Signer et distribuer l'installateur client léger

L'agent client est ce qu'un visiteur installe pour accéder aux sites de la plateforme. L'archive `souverainnet-client-<version>.tar.gz` le contient.

1. Vérifiez : `sha256sum -c SHA256SUMS`, puis `./installer-client somme`.
2. **Signez avec votre clé**, sur votre poste de signature (rien n'est signé dans ce dépôt) : `cosign sign-blob … SHA256SUMS`. Procédure essayée avec une clé jetable : `docs/exploitation/livraison.md` §2.
3. Signez la configuration avec `bin/souverain-signer-<plateforme>`, puis construisez vos paquets avec `clients/agent/paquets/construire.sh` (Go requis). Détail : `docs/exploitation/client-agent.md`.
4. Distribuez les paquets signés.

**À savoir** : les paquets d'essai livrés portent une clé d'essai et ne doivent pas être activés sur un poste réel. L'archive client pèse environ 32 Mo (toutes plates-formes) ; un exécutable seul pèse environ 6,6 Mio. Le besoin d'un installateur beaucoup plus léger, exprimé par le MOA, **n'est pas traité par ce guide**. Les paquets pour macOS (`.pkg`) et Android ne sont pas construits ; Windows (MSI) et rpm n'ont pas été essayés sur de vraies machines.

## 9. Ce qui n'est PAS encore fait ou NON VÉRIFIÉ

- **Matériel réel** : démarrage par systemd, ports, TPM, disques, ZFS, chiffrement, onduleurs. Aucun n'est installé ni émulé ici.
- **Installation réelle (non simulée)** de la plateforme sur Ubuntu 26.04 : seul le rôle `socle` a été essayé, dans un conteneur.
- **Keycloak réel** (connexion, second facteur) : non essayé, il est injoignable ici. Les essais utilisent des jetons d'essai signés.
- **Portail client par compte** : pas de realm locataires ; le portail s'ouvre par jeton d'API.
- **Hors connexion au déploiement** : essayé dans Chromium réel ; configuration de la passerelle générée mais non rechargée dans un vrai Caddy ; autres navigateurs, appareils réels et coupure réelle d'Internet non vérifiés.
- **Constructions et dépôts de 5 à 10 Gio** : non éprouvés de bout en bout. Un dépôt de 2,3 Gio a été essayé sur un vrai Garage.
- **Constructeur BuildKit sur une vraie grappe** et sous gVisor : non vérifié ; le Job réel a été essayé dans Docker.
- **Paquets de l'installateur client** : non signés ; clé et procédure de signature à votre charge.
- **Rôles non encore intégrés à l'installateur** : voir `./installer roles` et `docs/exploitation/livraison.md` §8.
- **Bascule réelle sur plusieurs postes** ; l'objectif de reprise de la classe Or reste rouge.
- **Navigateurs** autres que Chromium, appareils mobiles, lecteurs d'écran.

## 10. Où sont les décisions du MOA en attente

Rien n'est inventé : chaque valeur sans source est consignée.

- `docs/suivi/decisions-moa-a-signer.md` : décisions à signer (rien n'est signé par ce guide).
- `docs/suivi/coordination.md`, section décisions en attente du MOA : valeurs et choix par lot.
- `docs/exploitation/reglages.md` §5 : valeurs sans source.
- `docs/exploitation/livraison.md` §9 : signature des archives, paquet d'essai, outils de paquetage, ProductCode du MSI, message du paquet `.deb`.
- `docs/exploitation/depot-de-code.md` : décision du 2026-12-29 sur le dépôt de code (BuildKit sans privilèges), ratification du MOA attendue.
- Rôle de l'utilisateur connecté (`GET /api/v1/moi`) : absent, à ajouter à une prochaine tranche d'API.
