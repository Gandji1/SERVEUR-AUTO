# MariaDB mutualisée (DAT-06, ADR-05)

Opérateur MariaDB 26.10.2 et MariaDB 11.8.10 (`versions.lock`), grappe Galera à 3 membres sur 3 nœuds
distincts (`grappe-mutualisee.yaml`). Attribution d'une base : `apps/api/src/domaine/bases-mariadb.ts`.

## Exécuté (2026-12-06, grappe simulée k3d)

`tests/grappe/mariadb.test.ts` : 5/5 réussis. Il couvre les points suivants :

- 3 membres en marche, `wsrep_cluster_size` = 3, et réplication entre membres ;
- refus de lire la base d'une autre application ;
- limites de connexions et de durée de requête appliquées ;
- sauvegarde puis restauration ;
- validation de l'identifiant et du mot de passe.

## Non vérifié — DAT-06 reste « en cours »

- « Activée seulement si un modèle le demande » : aucun chemin ne crée encore une base à partir d'un manifeste
  (ni PostgreSQL ni MariaDB). La grappe est installée sans condition par la simulation. À fermer avec la chaîne de
  déploiement d'une application.
- Limite de taille (DAT-04) : seulement déclarée dans `plateforme.limites_bases`, sans application dure.
- `sqlAttributionMariadb` n'est appelée que par l'essai.
