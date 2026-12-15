# MariaDB mutualisée (DAT-06, ADR-05)

Opérateur MariaDB 26.10.2 et MariaDB 11.8.10 (`versions.lock`), grappe Galera à 3 membres sur 3 nœuds
distincts (`grappe-mutualisee.yaml`). Attribution d'une base : `apps/api/src/domaine/bases-mariadb.ts`.

## Isolement (DAT-01, corrigé après vérification indépendante)

- Bases et comptes des applications portent le préfixe fixe `app_` (`nomBaseMariadb`) : aucune ne peut porter le
  nom de `mysql`, `sys`, `plateforme`… ; ces noms sont de plus refusés.
- `_` et `%` sont des jokers dans un `GRANT ... ON base.*` : le nom de base y est échappé (`app\_a`).
- Quota (E-30 appliqué à MariaDB, DAT-06 « mêmes règles ») : `etatQuota` / `sqlQuotaMariadb` ; au-delà de 100 %
  `REVOKE` des écritures (lecture seule), au-delà de 110 % `ACCOUNT LOCK`, retour à la normale par restitution.
  - **Sessions déjà ouvertes** : MariaDB garde en cache les droits de niveau base d'une session ouverte avec une
    base par défaut (`-D app_x`) ; le `REVOKE` ne l'atteint pas, et `ACCOUNT LOCK` ne coupe aucune session. Les deux
    sanctions finissent donc par `KILL USER` (le pool de l'application se reconnecte sous les nouveaux droits, ou
    est refusé si le compte est verrouillé). À appliquer au changement d'état seulement. Le retour à `normal` ne
    coupe rien : une session ouverte pendant la sanction garde ses droits restreints jusqu'à sa reconnexion.
  - **Lecture seule conserve DELETE et DROP** — CHOIX À RATIFIER PAR LE MOA : E-30 dit « lecture seule » sans
    préciser les suppressions (sa forme PostgreSQL, `default_transaction_read_only`, est révocable par le rôle
    lui-même). La sortie de la sanction est de redescendre sous le quota : DELETE (lignes) et DROP (tables ; couvre
    TRUNCATE, seul moyen de rendre l'espace d'InnoDB sans OPTIMIZE) restent donc possibles ; INSERT, UPDATE et toute
    création (CREATE, ALTER) sont refusés.
  Non vérifié : le sondage périodique qui appelle ces fonctions (aucun planificateur n'existe encore ;
  PostgreSQL n'a pas non plus d'application automatique, seulement la déclaration).

## Non vérifié

- « Activée seulement si un modèle le demande » : branchée au script d'installation —
  `simulation.sh installer-si-demande <manifeste>…` consulte `decider.mjs` (qui appelle `mariadbDemandee`) et
  n'installe l'opérateur que si un manifeste demande `spec.services.database.engine: mariadb` (tests/infra/
  mariadb-activation.test.ts ; essai réel dans tests/grappe/mariadb.test.ts). NON BRANCHÉ côté API : la création
  d'une application (T2-11) ne provisionne aucun service de données et n'appelle ni ce script ni `mariadbDemandee`.
  `simulation.sh installer` reste l'installation inconditionnelle (essais, exploitation manuelle).
- Limite de taille (DAT-04) : mesurée et sanctionnée par des fonctions pures éprouvées sur la grappe, pas
  encore déclenchée automatiquement.
- `sqlAttributionMariadb` n'est appelée que par l'essai.

## Exécuté

Voir `tests/grappe/mariadb.test.ts` (résultats dans le rapport de session).
