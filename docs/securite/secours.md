# Compte de secours scellé — procédure (SEC-07, E-31 §5)

Le compte de secours permet d'administrer la plateforme quand Keycloak est indisponible. Son secret de 32 octets
n'existe nulle part en entier : il est partagé en **5 parts, dont 3 suffisent** (partage de Shamir sur GF(2⁸)).
La base ne garde que son empreinte scrypt. Toute activation ouvre une session de super-administration de
**1 heure**, émet une **alerte** et inscrit chaque requête au journal d'audit.

Code : `apps/api/src/domaine/secours.ts` (`ceremonie`, `activer`) et `apps/api/src/outils/ceremonie-secours.ts`.
Preuves : `tests/integration/secours.test.ts`.

## 1. Cérémonie de scellement

À faire à la mise en service, puis à chaque changement de détenteur, à chaque perte ou exposition supposée
d'une part, et après tout emploi réel du compte.

**Participants** : un opérateur de la cérémonie (connexion du propriétaire des tables) et les **cinq détenteurs**,
personnes distinctes ; au plus deux d'entre elles dans la même région ou le même service. Un témoin consigne le
déroulé ; il ne voit aucune part.

**Matériel** : un poste du MOA hors ligne pendant la remise des parts ; cinq supports scellés (enveloppes
inviolables numérotées ou supports chiffrés), un par détenteur.

**Déroulé** :

1. L'opérateur lance, depuis un **terminal interactif** (la commande refuse une sortie redirigée vers un fichier,
   un tube ou un journal) :

   ```bash
   SOUVERAIN_PG_MIGRATION='…' node apps/api/dist/outils/ceremonie-secours.js "Détenteur 1" "Détenteur 2" "Détenteur 3" "Détenteur 4" "Détenteur 5"
   ```

   Les libellés des détenteurs sont ceux du registre des détenteurs de parts (pas de donnée personnelle
   superflue) ; ils figurent dans l'audit de la cérémonie.
2. La commande scelle un **nouveau** secret : les anciennes parts cessent aussitôt de valoir, et toute session de
   secours encore ouverte est révoquée.
3. Pour chaque détenteur, à tour de rôle : seul ce détenteur regarde l'écran, appuie sur Entrée, recopie sa part
   (forme `secours-<n>-<43 caractères>`) sur son support, le scelle, puis appuie sur Entrée ; l'écran est effacé
   avant le suivant.
4. Le témoin vérifie que l'audit contient l'entrée `secours.scelle` (détenteurs, seuil 3, sessions révoquées) et
   qu'aucune part n'apparaît dans le journal ni dans l'historique du terminal.
5. Les supports sont rangés séparément, chacun sous la garde de son détenteur.

Si la commande s'interrompt après le scellement mais avant la dernière remise, **recommencer toute la
cérémonie** : les parts déjà remises ne valent plus rien sans les autres.

## 2. Activation (Keycloak indisponible)

1. Trois détenteurs au moins se réunissent (en personne ou par canal chiffré de bout en bout, jamais par courriel).
2. Les parts sont saisies dans l'appel `POST /api/v1/secours/activation` (clé d'idempotence requise) :
   5 essais par adresse, puis 1 par minute ; tout refus est audité et alerte, sans en donner le motif.
3. Le jeton `sec_…` reçu ouvre une session de **1 h**. Chaque requête est auditée sous l'auteur
   `secours:<session>` ; l'alerte « compte de secours ACTIVÉ » part immédiatement aux astreintes (POST JSON
   vers `SOUVERAIN_ALERTES_URL`, reprises bornées ; le serveur refuse de démarrer en production sans cette
   adresse). Deux canaux : l'alerte immédiate (rapide) et la remise persistante depuis l'événement
   `secours.active` (retentée jusqu'à accusé de réception, une seule fois par ce canal, même à plusieurs
   instances) : les astreintes peuvent donc recevoir l'alerte deux fois — jamais zéro. Les alertes hors bande
   par SMS (E-24 §3) attendent les modems du socle (SVC-10) : non réalisé.
4. Seules les routes de la plateforme sont ouvertes, avec les droits du super-administrateur.

## 3. Après tout emploi réel

1. Revue du journal d'audit de la session par un second super-administrateur.
2. **Nouvelle cérémonie** (§1) : les parts présentées ont été exposées.
3. Compte rendu au MOA.

## 4. Essais périodiques

Une fois par trimestre, en pré-production : activation avec 3 parts d'essai, vérification de l'alerte et de
l'audit, puis nouveau scellement de la pré-production. Aucune part de production n'est utilisée pour un essai.

## État

- Fonctions, commande et essais automatisés : en place (`tests/integration/secours.test.ts`).
- Cérémonie de production, désignation des cinq détenteurs, registre des détenteurs : **actions humaines du MOA,
  non réalisées** (non vérifié).
