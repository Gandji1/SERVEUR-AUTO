# Région d'écriture du registre (CLU-02) : inscription, isolement, promotion

Code : migrations `0012`, `0021`, `0028`, `0033` et `0038` (`apps/api/migrations`). Preuves : `tests/integration/noms.test.ts`
(CLU-02 : refus sur les 17 tables du registre, liste lue au catalogue et comparée à ce document ; promotion refusée sans
région inscrite ni isolement constaté).

## Principe

La région mère porte l'unique instance en écriture du registre ; les autres régions n'en ont qu'une copie
asynchrone (TDR CLU-02). La base décide, pas l'application : un déclencheur `registre_en_ecriture` refuse
(SQLSTATE 25006) toute écriture sur `noms`, `journal_noms`, `enregistrements_dns`, `transferts_noms`,
`extensions`, `parametres_registre`, `quotas_registre`, `configuration_extensions`, `noms_reserves`, `noms_notoires`,
`reservations_domaine`, `signalements_noms`, `configuration_domaines`, `pont_alias`,
`pont_courriel_organisations`, `ports_proxy_sortie` et `regles_sortie` quand la région de l'instance n'est pas la région d'écriture (`registre_region`). La région de l'instance est déduite de
`cluster_name` (réglage du serveur, qu'aucune session ne change) par la table `grappes_region` ; instance non
inscrite : écriture refusée (échec fermé). Seul le propriétaire de la base écrit `grappes_region`,
`registre_region`, `journal_region`.

## 1. Inscrire la grappe (au déploiement, par le propriétaire)

```sql
INSERT INTO grappes_region (grappe, region) VALUES ('<cluster_name de l''instance>', '<region>');
```

`<cluster_name>` est le réglage `cluster_name` de PostgreSQL de cette instance ; `<region>` suit `[a-z0-9-]{1,63}`.
La grappe de la région mère est inscrite avec la région `mere` (valeur initiale de `registre_region`). Chaque
région fille inscrit sa propre grappe avec sa région. Vérifier : `SELECT * FROM grappes_region;`.

## 2. Isoler l'ancienne région d'écriture (AVANT toute promotion)

L'isolement est un acte physique, constaté par l'exploitant : couper la réplication et l'accès réseau de
l'instance de la région d'écriture (pare-feu, arrêt de l'instance) de sorte qu'aucune écriture ne puisse plus
l'atteindre. Constater ensuite, motif écrit (10 à 500 caractères) :

```sql
SELECT constater_isolement_region('région mère isolée le <date> : <preuve de l''isolement>');
```

Cela journalise une ligne `journal_region` (région d'écriture actuelle → `isolee`). Le constat ne vaut que pour
UNE promotion : il est postérieur à la dernière promotion et visé à la région d'écriture alors en vigueur.

## 3. Promouvoir la nouvelle région (manuel, motivé, journalisé)

```sql
SELECT promouvoir_region_ecriture('<region>', '<motif>');
```

La base refuse : une région absente de `grappes_region`, la région déjà en écriture, la valeur `isolee`, un
motif hors de 10 à 500 caractères, et toute promotion sans constat d'isolement de l'ancienne région. Une ligne
`journal_region` (région avant → après, motif, auteur, date) est écrite. L'application n'a aucun accès à ces
fonctions (`REVOKE ... FROM PUBLIC`, aucun `GRANT`).

## 4. Retour à la région mère

Même procédure en sens inverse : isoler la région d'écriture actuelle (constat), puis promouvoir `mere`.
Resynchroniser d'abord la copie de la région mère sur la région d'écriture : sans cela, des écritures
confirmées seraient perdues (INV-04).

## Ce qui n'est PAS couvert ici (non vérifié)

- La copie asynchrone qui sert dans les autres régions (réplica PostgreSQL inter-régions, prévu avec
  CloudNativePG) n'est ni déployée ni prouvée dans ce dépôt : seule la protection en écriture côté base l'est.
- Le constat d'isolement est déclaratif (journalisé) : la base ne peut pas vérifier elle-même la coupure réseau.
  La preuve de l'isolement physique relève de la procédure d'exploitation et de TST-27 (non exécuté).
