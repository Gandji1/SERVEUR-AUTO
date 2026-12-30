# Guide du client : mettre votre site en ligne

Ce guide s'adresse à vous, client de la plateforme, qui voulez mettre en ligne votre site ou votre application. Pas besoin d'être technicien.

Vous n'envoyez votre code à personne : **vous le chargez vous-même** dans le portail, depuis votre navigateur. La plateforme le contrôle, le construit si besoin, puis le met en production avec sa base de données, son back-end et son front-end.

Les captures d'écran viennent de données d'exemple fictives (organisation Association Exemple). Elles sont régénérées par un script à chaque changement de l'interface.

## Ce qu'il vous faut avant de commencer

- L'adresse du portail, donnée par l'administrateur de la plateforme.
- L'identifiant de votre organisation et un jeton d'accès, donnés par l'administrateur. Le jeton est un mot de passe : ne le partagez pas, ne l'écrivez dans aucun fichier de votre site.
- Votre code, sur votre ordinateur.

À savoir : la connexion par compte (identifiant et second facteur) n'est pas encore construite pour les clients. Aujourd'hui, le portail s'ouvre avec l'identifiant de l'organisation et le jeton.

> **Si ça ne marche pas** : un message en rouge s'affiche toujours en français. Voyez la dernière section de ce guide, Erreurs courantes et remèdes.

## Créer mon compte et déployer mon premier site

Si l'administrateur vous a donné **un lien** (par exemple `portail.votre-domaine`), vous n'avez ni identifiant d'organisation ni jeton à demander :

1. Ouvrez le lien. Vous voyez « Déployez votre site sur SouverainNet » et, plus bas, les « Tarifs en vigueur » : lisez-les avant de continuer.
   Chaque classe de service porte la ligne Tarif en vigueur suivie du nom du plan : c'est ce que la plateforme vous facturera ; si l'usage est gratuit, la page le dit.
2. Cliquez sur « Se connecter / Créer mon compte ». Vous êtes conduit au formulaire sécurisé de la plateforme : créez votre compte (mot de passe de
   12 caractères au moins), puis vous revenez ici. Aucune validation n'est attendue : votre espace est prêt tout de suite.
3. Votre organisation est déjà créée. Vous pouvez changer son nom (« Nom de l’organisation », puis « Enregistrer le nom »).
4. Déposez votre site comme aux étapes 3 et 4 ci-dessous.
5. Quand vous avez fini, cliquez sur « Se déconnecter ».

À savoir : votre espace a des **plafonds de protection** (nombre de sites, disque, déploiements par heure) ; ce ne sont pas des tarifs. Les tarifs
affichés s'appliquent à votre consommation : tarif nul, vous ne payez rien ; sinon vous recevez une facture mensuelle. Une facture impayée entraîne des
rappels puis la suspension de votre espace (vos sites sont conservés). Le courriel saisi n'est pas vérifié pour l'instant : notez votre mot de passe.

> **Si ça ne marche pas** : « Trop d’inscriptions depuis votre adresse pour l’instant : réessayez dans une heure. » ou « Les inscriptions du jour sont closes : réessayez demain, ou contactez l’administrateur de la plateforme. » : patientez ou contactez l'administrateur.

## Étape 1. Se connecter au portail avec un jeton

1. Ouvrez l'adresse du portail.
2. Dans « Identifiant de l’organisation », collez l'identifiant donné par l'administrateur.
3. Dans « Jeton d’API », collez le jeton.
4. Cliquez sur « Ouvrir ».

![Accueil du portail](captures/portail-01-accueil.png)

*Les valeurs de cette capture sont des valeurs de documentation, pas de vrais identifiants.*

Le jeton reste seulement dans la page ouverte. Il n'est ni enregistré dans le navigateur ni envoyé ailleurs. Quand vous avez fini, cliquez sur « Oublier le jeton ».

> **Si ça ne marche pas** : le message « Jeton absent, invalide, expiré ou révoqué. » veut dire que le jeton est faux ou périmé. Redemandez-en un à l'administrateur.

## Étape 2. Préparer votre code

Rien de spécial à écrire le jour du chargement. Vous pouvez charger :

| Votre cas | Ce que vous chargez |
| --- | --- |
| Site statique (pages, images, styles) | un fichier zip, ou un dossier |
| Site avec back-end (Node, PHP…) | un dossier ou une archive (zip, tar, tar.gz) avec votre code |
| Site avec base de données | le code, puis un fichier de base (.sql, .sql.gz, .dump) |

Trois façons de présenter votre code, au choix : un dossier complet, une archive, ou une sélection de fichiers. Dans tous les cas, votre navigateur les ramène à une seule archive avant l'envoi.

Pour un site avec back-end, il faut dans votre code soit un fichier de construction (un `Dockerfile`), soit l'un des modèles techniques connus de la plateforme (Node ou PHP). En cas de doute, demandez à l'administrateur.

Il n'y a pas de limite de taille propre à l'outil. La seule limite est le quota de disque de votre organisation, fixé par l'administrateur.

## Étape 3. Charger un site statique

Pour un site fait seulement de pages, d'images et de styles, utilisez l'onglet « Applications », section « Publier un site par archive ». Trois boutons, dans l'ordre.

1. Choisissez votre fichier zip, puis cliquez sur « 1. Déposer en quarantaine ».
2. Cliquez sur « 2. Contrôler l’archive ». La plateforme vérifie la taille, la structure, les types de fichiers et lance l'antivirus.
3. Indiquez le « Nom du site », l'« Extension » et la « Région » (donnés par l'administrateur), puis cliquez sur « 3. Publier ».

![Choix du fichier zip](captures/portail-03-publier-choix.png)

![Archive contrôlée, informations du site](captures/portail-04-publier-controle.png)

Quand le message « Le site est publié. » apparaît, votre site existe. Son adresse est le nom du site, un point, puis l'extension.

![Site publié](captures/portail-05-publier-resultat.png)

Pour mettre à jour un site existant, choisissez-le dans « Cible » au lieu de « Nouveau site ».

> **Si ça ne marche pas** : si l'antivirus trouve un programme malveillant, rien n'est publié et le message le dit. Nettoyez vos fichiers et recommencez.

## Étape 4. Charger un site avec back-end ou base de données

Ouvrez l'onglet « Déposer du code ».

1. Dans « Contenu déposé », laissez « Code de l’application ».
2. Choisissez « Un dossier complet » ou « Une archive ou des fichiers ».
3. Dans « Application visée », choisissez l'application qui recevra ce code, ou laissez « Aucune pour l’instant ».
4. Cliquez sur « Déposer ».

![Choix du code](captures/portail-06-depot-choix.png)

Une barre de progression montre les phases : calcul de l'empreinte, envoi des parts, assemblage, vérification par la plateforme.

![Progression de l'envoi](captures/portail-07-depot-progression.png)

**Reprise** : si votre connexion se coupe, ou si vous cliquez sur « Interrompre l’envoi », choisissez le même contenu et cliquez de nouveau sur « Déposer ». Seules les parties manquantes sont renvoyées.

Quand le dépôt est vérifié, deux boutons apparaissent : « Construire l’image » et « Déployer (code et base ensemble) ».

![Dépôt vérifié](captures/portail-08-depot-verifie.png)

- « Construire l’image » fabrique votre application à partir de votre code, dans un espace isolé, sans accès à rien de secret.
- « Déployer (code et base ensemble) » la met en service. Les étapes sont automatiques : sauvegarde, migration de la base, démarrage, test de santé.

## Étape 5. Choisir la base de données

La plateforme gère deux bases : PostgreSQL et MariaDB. Vous chargez soit un fichier de base, soit vos migrations.

1. Dans « Contenu déposé », choisissez « Base de données (export SQL ou dump) ».
2. Choisissez un seul fichier avec « Fichier de base (.sql, .sql.gz, .dump) ».
3. Choisissez l'« Application visée » : une base ne se charge jamais sans application.
4. Cliquez sur « Déposer », puis sur « Appliquer la base à l’application ».

![Chargement d'une base](captures/portail-10-depot-base.png)

La base est appliquée sous votre code déjà en service, en une seule transaction, après une sauvegarde. Si le test de santé échoue ensuite, la base est restaurée. Rejouer le même fichier ne la réapplique pas deux fois.

Vos **migrations** (les scripts qui font évoluer la base de version en version) suivent le déploiement. Vous les indiquez avec votre code. Aujourd'hui, l'identifiant de migration est transmis explicitement au déploiement : la détection automatique du dossier de migrations de votre paquet n'est pas faite.

Un fichier `.dump` est seulement accepté pour PostgreSQL. Pour MariaDB, utilisez un fichier `.sql`.

> **Si ça ne marche pas** : le message « Une base se dépose en un seul fichier (sql, sql.gz, dump). » veut dire que vous avez choisi plusieurs fichiers.

## Étape 6. Activer ou désactiver le mode hors connexion

**Ce que c'est, en mots simples.** Une fois que quelqu'un a visité votre site une première fois avec Internet, le site peut s'ouvrir ensuite sans Internet, sur son téléphone ou son ordinateur. C'est utile si la connexion est rare ou instable.

**Ce qui est conservé.** Seulement les pages que vous avez choisies. Ces pages sont copiées dans le navigateur du visiteur. Une copie n'est plus servie au bout de 35 jours.

**Ce qui n'est jamais conservé.** Les réponses privées ou marquées ne pas stocker, celles qui demandent une connexion, celles propres à une session. Quand le visiteur se déconnecte, tout est effacé. Si une page est retirée ou devient interdite, sa copie est supprimée.

**Les quatre niveaux, et lequel choisir.**

| Niveau | Ce que le visiteur peut faire sans Internet | Pour quel site |
| --- | --- | --- |
| Aucun (par défaut) | rien : il faut Internet | un site qui n'a pas besoin du hors connexion |
| Lecture seule (L) | lire les pages choisies | vitrine, catalogue, documentation, horaires |
| Lecture et écritures différées (A) | lire, et saisir ; les saisies partent au retour d'Internet | un site où l'on remplit des formulaires ; demande que votre site utilise le kit de synchronisation de la plateforme |
| Niveau N | comme le niveau A | l'îlot local sans Internet n'est pas livré aujourd'hui : ne le choisissez pas |

En cas de doute : **Lecture seule**. Si une saisie faite sans Internet est en conflit avec une version plus récente, la plateforme le signale au visiteur : elle n'écrase jamais en silence. Un bandeau « Hors connexion, données non synchronisées » reste visible tant qu'une saisie n'est pas envoyée.

**Où l'activer.** Dans l'onglet « Déposer du code », au moment du déploiement, le cadre « Utilisation hors connexion Internet » propose la case « Le site peut s’ouvrir sans Internet ». **Elle est décochée par défaut** : le site demande alors toujours Internet et rien n'est conservé sur l'appareil du visiteur. Cochez-la pour activer le mode. Vous choisissez ensuite :

- le « Niveau » : « Lecture seule » ou « Lecture et écritures différées » (l'îlot local n'est pas livré et est refusé) ;
- les pages disponibles hors connexion, une par ligne (par exemple `/catalogue` ou `/produit/*`). **Vide : tout le site, pour un site statique.** Pour un autre site, la liste est obligatoire ;
- l'espace maximal sur l'appareil, en Mo (100 par défaut, de 1 à 1024).

Pour changer d'avis plus tard, le choix se modifie sur l'application déjà en ligne (par l'administrateur, voir son guide) ou en déposant une nouvelle version avec l'autre choix. Pour le désactiver : décochez la case et déployez ; les visiteurs sont concernés dès leur prochaine visite.

**Important.** Le site s'ouvre sans Internet **après une première visite en ligne** : c'est à ce moment-là que ses pages sont conservées sur l'appareil. Les pages privées ou réservées à un compte ne sont jamais conservées. Un site avec back-end dynamique (Node, PHP…) doit ajouter lui-même une ligne dans ses pages (la plateforme ne le fait pas à sa place ; décision du MOA en attente) : demandez à l'administrateur.

![Interrupteur hors connexion](captures/portail-09-hors-connexion.png)

Ce qui est prouvé : le navigateur réel (Chromium) ouvre le site hors connexion, respecte le quota et la file d'attente, gère les conflits (essais exécutés). Non vérifié : Firefox, Safari, navigateurs de téléphone et appareils réels, et un essai de 30 jours sans Internet.

## Étape 7. Lier votre nom de domaine

Le nom de votre site se compose de deux parties : le nom du site et l'extension. Pour un site statique, vous les saisissez à l'étape 3. L'administrateur réserve ce nom et vous l'attribue dans la console, écran « Domaines ». Vous n'avez pas d'écran « Domaines » dans le portail : demandez-lui de le faire.

Les enregistrements techniques (adresses) sont gérés par l'administrateur. Une adresse hors des plages publiques de la plateforme est refusée.

## Étape 8. Déployer et vérifier que c'est en production

Si vous avez cliqué sur « Déployer (code et base ensemble) », ou publié votre site statique, voici comment vérifier :

1. Ouvrez l'onglet « Applications ».
2. Cherchez votre application dans la liste. Son état doit être « en service ». « brouillon » veut dire qu'elle n'a pas encore été mise en service.
3. Sous « Application visée » de l'onglet « Déposer du code », la ligne « Paire en service » indique le numéro de version du code et de la base en service.
4. Ouvrez l'adresse de votre site dans un autre onglet.

![Liste des applications](captures/portail-02-applications.png)

Le déploiement se suit dans la liste : un état « mise à jour » ou « provisionnement » est normal pendant quelques instants.

Ce qui n'est pas vérifié : un déploiement complet sur une vraie grappe de machines. Les essais couvrent l'API, la base et le navigateur réels, mais pas les machines de production (voir la fin de ce guide).

## Étape 9. Mettre à jour

Pour une nouvelle version, répétez l'étape 4 en choisissant votre application dans « Application visée », puis « Déployer (code et base ensemble) ». Le code et la base forment une paire : ils changent **ensemble**, jamais l'un sans l'autre.

Ce que la plateforme fait pour vous :

1. une sauvegarde de sécurité avant toute migration ;
2. la migration de la base ;
3. le démarrage du nouveau code avec un test de santé ;
4. **en cas d'échec, retour arrière automatique du code et de la base** vers la version précédente.

Si votre migration est compatible avec l'ancienne version (ajouter une colonne facultative, un index), le retour arrière ne touche à aucune donnée. Si elle ne l'est pas, le retour arrière restaure la sauvegarde d'avant : **les écritures faites entre-temps sont perdues**. Cette option demande une décision explicite, et elle est à signer par le responsable de la plateforme.

Pour un site statique, choisissez-le dans « Cible » à l'étape 3 : le contenu est remplacé par la nouvelle version.

## Étape 10. Revenir en arrière

Si la nouvelle version ne vous convient pas, retrouvez votre application dans l'onglet « Applications » et cliquez sur « Revenir à la version précédente ». Le bouton est proposé seulement quand l'état de l'application le permet.

Vous avez aussi : « Arrêter », « Désactiver », « Redémarrer » et « Supprimer ». La suppression demande de retaper le nom exact de l'application : elle ne peut pas être annulée depuis cet écran.

## Étape 11. Sauvegardes

La plateforme sauvegarde votre application automatiquement, et avant chaque migration. Pour les voir :

1. Ouvrez l'onglet « Sauvegardes ».
2. Choisissez votre application, puis cliquez sur « Afficher les sauvegardes ».

![Liste des sauvegardes](captures/portail-11-sauvegardes.png)

Chaque ligne indique la date, la conservation et une preuve : « restaurée avec succès » ou « jamais restaurée : non prouvée ». Une sauvegarde jamais restaurée n'est pas encore une preuve qu'on peut s'en servir.

Pour restaurer : cliquez sur « Restaurer », choisissez la portée, puis la cible. Préférez « Un espace isolé (rien n’est écrasé) ». « L’origine (écrase l’existant) » remplace vos données actuelles et demande une confirmation. Terminez par « Lancer la restauration ».

Vous pouvez aussi suivre votre consommation dans l'onglet « Données » avec « Afficher le relevé » et « Exporter en CSV ».

![Relevé de consommation](captures/portail-12-donnees.png)

## Erreurs courantes et remèdes

| Ce que vous voyez | Que faire |
| --- | --- |
| « Jeton absent, invalide, expiré ou révoqué. » | Redemandez un jeton à l'administrateur. |
| « Ce jeton n’a pas la portée nécessaire pour cette action. » | Votre jeton ne permet pas d'écrire : demandez un jeton avec les droits d'écriture sur les applications. |
| « Votre rôle ne permet pas cette action. » | Cette action est réservée à un autre rôle. |
| « Rien à déposer : choisissez un dossier, une archive ou des fichiers. » | Choisissez votre code avant de cliquer sur « Déposer ». |
| « Envoi interrompu. Relancez le même dépôt pour reprendre. » | Cliquez de nouveau sur « Déposer » avec le même contenu. |
| « Archive refusée : structure, chemins ou types de fichiers non conformes. » | Retirez les chemins absolus, les liens spéciaux et les fichiers inattendus, puis refaites l'archive. |
| « Archive refusée : elle dépasse la taille permise. » | Allégez l'archive ou demandez un quota plus grand. |
| « Archive refusée : l’antivirus y a trouvé un programme malveillant. » | Nettoyez vos fichiers : rien n'est publié tant que l'antivirus n'est pas satisfait. |
| « Antivirus indisponible : le contrôle sera repris, rien n’a été modifié. » | Attendez un peu et relancez le contrôle. |
| « Le délai de dépôt est échu : redemandez un dépôt. » | Recommencez le dépôt : les liens d'envoi ne durent que quelques minutes. |
| « Trop de requêtes : patientez quelques secondes. » | Attendez quelques secondes. |
| « Suppression refusée : la rétention de cette sauvegarde court encore. » | Normal : une sauvegarde ne se supprime pas avant la fin de sa durée de conservation. |

Si un déploiement échoue, vous n'avez rien à défaire : le retour arrière est automatique. Notez l'heure et le nom de l'application et prévenez l'administrateur.

## Ce qui n'est pas encore fait ou pas vérifié

- La connexion par compte client existe (inscription ouverte, sans validation, décision de l'utilisateur à signer) mais n'a été essayée que contre un Keycloak d'essai ; le courriel n'est pas vérifié ; le jeton reste possible.
- Le hors connexion est essayé dans un navigateur réel (Chromium) ; les autres navigateurs, les téléphones et la vraie coupure d'Internet ne sont pas vérifiés. Pour un site dynamique, la plateforme n'ajoute pas elle-même la balise d'enregistrement.
- La construction et le dépôt de très gros paquets (5 à 10 Gio) n'ont pas été éprouvés de bout en bout.
- Le déploiement sur de vraies machines de production n'a pas été essayé ; les essais utilisent des bases, une API et un navigateur réels.
- La détection automatique des migrations d'un paquet n'est pas faite.
