# Vérification indépendante du 2026-12-02 — CLU-18 et OBS-07

Agent `verificateur`, contexte neuf, périmètre CLU-18 (T1-05) et OBS-07 (T1-04), dépôt au commit `780ef45`.
Verdict : **les deux exigences restent insuffisantes pour passer à « fait »**. Statuts inchangés dans
`plan/statut.csv` : CLU-18 `en_cours`, OBS-07 `a_faire`.

Ce document existe pour que ce qui a été constaté ne se reperde pas. Il n'est pas une preuve : les preuves
sont les essais exécutés.

## CLU-18 — insuffisant

| N° | Constat | Suite donnée |
|---|---|---|
| 1 | `infra/platform/cnpg/simulation.sh` faisait `docker save` par la **seule empreinte** : l'archive n'a pas d'étiquette (RepoTags nul), `ctr import` l'enregistre sous un nom inventé, et sur un **nœud vierge** l'installation échouait (sortie 1). Le « 1 passed, 98,9 s » de la session précédente avait été obtenu sur un état de nœud fabriqué à la main pendant la mise au point, pas par l'artefact commité. | **Corrigé** : l'archive porte l'étiquette **et** l'empreinte ; les deux noms ne sont posés qu'à partir de l'enregistrement qui porte exactement l'empreinte attendue, sinon le script échoue. Une cible `purger` retire les images des nœuds, et l'essai l'appelle avant d'installer : il échoue donc désormais si l'import ne sait pas peupler un nœud vierge. La sortie du script est conservée en cas d'échec. |
| 2 | Aucun essai ne contrôlait `postgresql.synchronous` : en supprimer la strophe ne faisait tomber aucun essai, et la relecture de l'écriture après bascule ne détectait une perte que par chance. Le réglage est bien effectif (mesuré en vol), donc le changement était un durcissement, mais non protégé. | **Corrigé en partie** : la strophe est contrôlée dans le manifeste (méthode `any`, nombre ≥ 1, `dataDurability: required`) ; l'essai constate la réplication synchrone **effective** avant de tuer le primaire (liste des répliques synchrones non vide, au moins une réplique en état `sync` ou `quorum`), et que l'opérateur a bien appliqué la politique de durabilité dans la grappe vivante. La seconde moitié demandée — privée de ses répliques, la grappe refuse de confirmer au lieu de perdre — a été écrite, essayée, et **retirée parce qu'instable** : un pod de réplique supprimé revient en moins de vingt secondes, la confirmation finit donc par arriver et l'essai réussissait pour la mauvaise raison. Elle est **non vérifiée** et revient au ticket T2-06, qui peut arrêter des instances durablement. |
| 3 | « Le plan de contrôle s'exécute en au moins deux instances » n'est pas démontré : l'essai remplace l'image de l'API par l'image de bac à sable et retire la sonde de disponibilité. Il prouve l'ordonnancement, pas l'exécution. Rien ne montre non plus que l'API emploie `souverain-controle-pg`. | **Non corrigé, et c'est ce qui retient CLU-18** : l'API n'est publiée qu'au ticket T2-06. L'essai manquant est : image publiée de l'API, deux répliques servant réellement des requêtes, chacune branchée sur la grappe dédiée. |

Écarts de simulation jugés **acceptables**, sans effet sur la preuve de SEC-11 : `imagePullPolicy` de
l'opérateur ramenée à `IfNotPresent` après application ; nom par empreinte posé dans le nœud après constat.
Réserves notées : le manifeste amont désigne l'opérateur par son étiquette, donc le pod de l'opérateur ne
serait pas conforme à SEC-11 en production (à reprendre en T2-10) ; une fois l'alias posé, containerd ne
revérifie plus l'empreinte, et SEC-11 repose alors sur le contrôle du script.

Autres points relevés : `failoverQuorum: false` dans la spécification vivante de CNPG, qu'aucun ADR ni essai
ne saisit (à trancher) ; divergence de réglages de base entre les deux grappes, **corrigée** (la grappe du
plan de contrôle reçoit le même `bootstrap.initdb` UTF8 et collation C que la grappe mutualisée, ADM-11,
ADM-12).

## OBS-07 — insuffisant

Trois essais statiques rejoués verts. **Les sept essais d'exécution n'ont pas pu être rejoués** :
`infra/socle/simulation.sh` tire `codeberg.org/forgejo/forgejo`, et la politique réseau de l'environnement
refuse cet hôte. C'est déjà un constat : la preuve d'OBS-07 dépend d'un hôte amont qui n'est dans aucun
miroir du projet, donc elle n'est pas rejouable à la demande.

Reproduit à la main, sans Forgejo : réseau Docker interne réellement sans Internet (résolution impossible
depuis le client), dépôt `apt` signé, installation hors ligne réussie, index falsifié refusé avec le message
que l'essai attend. Un témoin **non prévu** par l'essai a été ajouté par le vérificateur : dépôt resigné par
une clé étrangère → `NO_PUBKEY`, mise à jour refusée. Nuance utile : `apt-get update` sort tout de même 0
(avertissement, anciens index conservés), donc une signature cassée **arrête les mises à jour en silence** ;
rien ne couvre ce cas.

Points bloquants, à reprendre au ticket T1-04 (aucun n'est corrigé ici) :

1. **Portée** : le miroir ne contient qu'un paquet (`hello`), une image (busybox), un paquet npm (`ms`) et un
   module Go (`golang.org/x/text`). Aucun des paquets figés du socle lui-même (chrony, tang, clevis,
   kea-dhcp4-server, pdns-recursor) n'y est, et l'image du socle est construite **avec** Internet.
   « Réparer et redéployer sans Internet » n'est donc pas démontré. Essai manquant : installer le jeu de
   paquets de `versions.lock`, ou reconstruire un socle, depuis le seul miroir.
2. **Mise à jour : non testée du tout.** Aucun essai n'installe une version N puis passe à N+1 depuis le
   miroir, ni pour apt, ni pour npm, ni pour Go. La moitié du libellé du ticket n'est pas couverte.
3. **Images** : les essais recopient une image vers un répertoire OCI et comptent les blobs ; rien n'exécute
   un conteneur depuis le miroir interne, et rien ne contrôle l'empreinte de ce qui revient. Essai manquant :
   exécution depuis le miroir **par empreinte** (SEC-11), plus un témoin sur empreinte falsifiée.
4. **Aucun témoin d'intégrité pour npm et Go**, contrairement à apt : un `go.sum` faussé ou une archive
   altérée n'est jamais montré refusé.
5. **Harnais** : les essais npm et Go tirent leurs images d'exécution depuis Internet au moment de l'essai.
   Le chemin produit est hors ligne, la preuve non. Tolérable aujourd'hui, intenable pour OBS-08.
6. Effet de bord mineur : un essai corrompt `Packages` sur un socle sans le restaurer (sans conséquence dans
   l'ordre actuel, à corriger tout de même).

## T1-01 à T1-03 (hors périmètre, relevé au passage)

Le commit `780ef45` ne prétend rien prouver qu'il ne prouve pas. Une réserve de fond : `tools/trace.py` ne
conditionne « fait » pour une exigence de méthode T qu'à l'existence d'un essai qui cite l'identifiant, sans
fichier de preuve ; les essais de cohérence débloqueraient donc mécaniquement « fait » pour INF-01 à INF-18,
SEC-01, INV-01 et JUR-09 dès qu'on éditerait `plan/statut.csv`. Le seul garde-fou est l'essai qui interdit
ces statuts (`tests/infra/materiel-locaux.test.ts`), et il ne tient que tant que personne ne le supprime.
Deux titres d'essais qui énonçaient un comportement alors qu'ils lisent un fichier ont été **réécrits**.

## Ce qui n'a pas pu être exécuté

`make verifier` : non exécutable dans cet environnement, le `globalSetup` Keycloak exigeant `quay.io`, hôte
refusé par la politique réseau. Les essais de `tests/socle` : `codeberg.org` refusé. Ces deux hôtes sont à
ouvrir par le MOA pour que la porte complète et la preuve d'OBS-07 soient rejouables ici.
