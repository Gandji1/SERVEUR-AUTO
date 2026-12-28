# Site de sauvegarde — immuabilité et purge (T3-04 : BAK-03, BAK-05, BAK-06)

| Fichier | Rôle | État de preuve |
|---|---|---|
| `restic-ajout-seul.md` | dépôt restic en ajout seul, séparation des identités, limites | rest-server `--append-only` RÉEL éprouvé par `tests/integration/sauvegardes-immuabilite.test.ts` (TST-21) |
| `purge_restic.py` | purge exécutée sur le site, fondée sur l'heure d'ARRIVÉE (pas la date déclarée) | éprouvée sur restic réel (même test) |
| `zfs-delegation.sh` | droits ZFS : `sauv-instantanes` (snapshot, hold), `sauv-purge` (release, destroy), rien pour la grappe | texte contrôlé ; **ZFS réel : non vérifié** |
| `zfs-instantanes.sh` | instantanés horaires sous `hold`, 35 jours, purge par le seul compte de purge | texte contrôlé ; **ZFS réel : non vérifié** |

Restauration d'application et exercices (BAK-03, BAK-06) : code dans `apps/api/src/domaine/sauvegardes-restauration.ts`,
`sauvegardes-restic.ts`, `sauvegardes-exercices.ts`, `sauvegardes-exercices-fond.ts` ; tests `tests/integration/sauvegardes-restauration-*.test.ts`
et `sauvegardes-exercices.test.ts`.
