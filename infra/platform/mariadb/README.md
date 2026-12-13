# MariaDB mutualisée (DAT-06, ADR-05)

Opérateur MariaDB 26.10.2 et MariaDB 11.8.10 (`versions.lock`), grappe Galera à 3 membres sur 3 nœuds
distincts (`grappe-mutualisee.yaml`). Attribution d'une base : `apps/api/src/domaine/bases-mariadb.ts`.

## Isolement (DAT-01, corrigé après vérification indépendante)

- Bases et comptes des applications portent le préfixe fixe `app_` (`nomBaseMariadb`) : aucune ne peut porter le
  nom de `mysql`, `sys`, `plateforme`… ; ces noms sont de plus refusés.
- `_` et `%` sont des jokers dans un `GRANT ... ON base.*` : le nom de base y est échappé (`app\_a`).
- Quota (E-30 appliqué à MariaDB, DAT-06 « mêmes règles ») : `etatQuota` / `sqlQuotaMariadb` ; au-delà de 100 %
  `REVOKE` des écritures (lecture seule), au-delà de 110 % `ACCOUNT LOCK`, retour à la normale par restitution.
  Les sessions déjà ouvertes lors de la suspension ne sont pas tuées. Non vérifié : le sondage périodique qui
  appelle ces fonctions (aucun planificateur n'existe encore ; PostgreSQL n'a pas non plus d'application
  automatique, seulement la déclaration).

## Non vérifié

- « Activée seulement si un modèle le demande » : `mariadbDemandee` n'est appelée par aucun code ; la simulation
  installe l'opérateur sans condition. À brancher dans la chaîne de déploiement des applications (non écrite).
- Limite de taille (DAT-04) : mesurée et sanctionnée par des fonctions pures éprouvées sur la grappe, pas
  encore déclenchée automatiquement.
- `sqlAttributionMariadb` n'est appelée que par l'essai.

## Exécuté

Voir `tests/grappe/mariadb.test.ts` (résultats dans le rapport de session).
