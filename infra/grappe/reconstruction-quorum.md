# Perte du quorum du plan de contrôle : procédure de reconstruction (CLU-22, TST-36, INV-04)

Portée : le plan de contrôle d'une région perd son quorum (etcd de k3s : au moins 2 serveurs sur 3 ; base PostgreSQL du
registre : au moins 2 instances sur 3). Principe : **reconstruire depuis la dernière sauvegarde du site de sauvegarde,
reprendre en LECTURE SEULE, n'ouvrir l'ÉCRITURE qu'après une vérification d'intégrité réussie. Échec fermé : au moindre
doute, la base reste en lecture seule.** Aucune écriture confirmée n'est perdue (INV-04) ou la reprise est refusée.

États (contracts/machines/reconstruction-quorum.json) : `ECRITURE → QUORUM_PERDU → RECONSTRUCTION → LECTURE_SEULE →
ECRITURE` (verdict positif) ou `INTEGRITE_REFUSEE` (lecture seule ; nouvelle reconstruction possible). La base refuse
elle-même les entrées d'audit métier hors de l'état `ECRITURE` (migration 0075) : toute écriture auditée du plan de contrôle
est donc refusée, quel que soit le code appelant.

## 0. Avant de commencer (quelqu'un d'habilité, jamais seul : double approbation à décider, voir coordination.md)
1. Constater la perte : `kubectl get nodes` muet ou `etcdserver: no leader` ; `pg_isready` refusé sur au moins 2 instances.
2. Arrêter le plan de contrôle (API) : il ne sert PAS la base avant la fin de la procédure. Les applications des
   locataires continuent de tourner (autonomie de la région) ; aucune écriture du plan de contrôle n'est possible.
3. Obtenir du site de sauvegarde : l'identité de restauration (BAK-04, jamais stockée dans la grappe), la dernière
   sauvegarde `plateforme:controle` (identifiant, manifeste) et l'instantané etcd le plus récent (toutes les 6 h, 14 j).

## 1. etcd (k3s)
Instantané : `k3s etcd-snapshot save` (planifié toutes les 6 h, TDR §16.1), copié HORS grappe avec son empreinte SHA-256
(manifeste). Reconstruction, serveurs arrêtés et données etcd effacées :
1. Vérifier l'empreinte de l'instantané contre le manifeste : **différente = ne PAS restaurer** (échec fermé).
2. Sur le premier serveur : `k3s server --cluster-reset --cluster-reset-restore-path=<instantané>` (avec le jeton de la grappe).
3. Démarrer ce serveur, attendre l'API ; puis démarrer les deux autres avec un répertoire etcd VIDE : ils rejoignent.
4. Constat : 3 serveurs prêts, `/readyz/etcd` = ok. Limite écrite : ce qui a été écrit dans etcd après l'instantané est
   perdu (RPO 6 h) ; l'état voulu des applications et les données métier sont dans PostgreSQL, pas dans etcd.
Version k3d de la même séquence, exécutée par le test : `infra/grappe/reconstruction-etcd.sh` (tests/grappe/quorum.test.ts).

## 2. Base du registre (PostgreSQL, grappe CloudNativePG `souverain-controle-pg`)
1. Recréer la grappe vide (3 instances), hors service pour l'API.
2. Reconstruire : `reconstruireControle` (apps/api/src/domaine/reconstruction-quorum.ts) depuis le manifeste du site de
   sauvegarde : tout est lu, comparé aux empreintes (chiffré et clair) et déchiffré AVANT la première écriture ; la base est
   restaurée ; la reconstruction passe `perdre_quorum → demarrer_reconstruction → reconstruction_terminee` (génération + 1 :
   l'état « ECRITURE » porté par la sauvegarde n'est jamais repris tel quel) ; chaque étape est auditée (`reconstruction.*`).
3. Vérification d'intégrité (`verifierEtReprendre`), base en lecture seule. TOUS les contrôles suivants doivent réussir ;
   un contrôle absent, impossible ou négatif refuse :
   - sceaux : la chaîne d'empreintes du journal d'audit est intacte (ADM-06) ;
   - ancre : la base concorde avec la copie hors site du journal (ADM-06) ;
   - empreintes de la sauvegarde : manifeste et objets du dépôt concordent ;
   - dernier état confirmé : le dernier rang ancré hors site existe dans la base reconstruite avec la même empreinte, et
     la base ne s'arrête pas avant lui (écriture confirmée perdue = refus) ;
   - etcd (si exigé) : quorum rétabli et instantané conforme à l'empreinte relevée.
4. Verdict positif : `ECRITURE` ; le verdict est lié à la tête scellée du journal (refusé par la base sinon). Verdict
   négatif : `INTEGRITE_REFUSEE`, motifs au journal d'audit ; ne PAS forcer. Restaurer une sauvegarde plus récente, rejouer
   les journaux (BAK-07, restauration à un instant) puis recommencer : `demarrer_reconstruction` est permis depuis cet état.
5. Brancher l'API sur la base reconstruite ; la garde HTTP (`garderRequete`) refuse l'écriture tant que l'état n'est pas
   `ECRITURE`, la lecture seule étant servie.

## 3. Valkey
Aucune restauration : Valkey ne porte aucune donnée dont la perte soit inacceptable (DAT-17, ADR-09). Il est recréé vide ;
les sessions et caches se reconstruisent, les utilisateurs se reconnectent.

## Limites (écrites)
- Dernier état confirmé = dernier segment ANCRÉ hors site (ADM-06) : les entrées d'audit postérieures au dernier ancrage ne
  sont retrouvées que par le rejeu des journaux (RPO 5 min, E-25) ; la période d'ancrage borne donc ce qui est prouvé.
- Matériel, machines virtuelles, disques chiffrés : non vérifiés (ENG-07) ; essai sur conteneurs k3d et PostgreSQL réel.
