# PostgreSQL (T2-06) — CloudNativePG 1.30.2, PostgreSQL 18.6

| Fichier | Rôle |
|---|---|
| `grappe-mutualisee.yaml` | Grappe mutualisée de référence : 3 instances, quorum synchrone, anti-affinité stricte, disque local |
| `pooler-mutualisee.yaml` | Mutualiseur PgBouncer (ADR-38, mode transaction) devant la grappe mutualisée (DAT-04) |
| `grappe-dediee.yaml` | Modèle de grappe dédiée (Or ; santé après attestation JUR-04, D8), rempli par le moteur (T2-11) |
| `attribuer-base.sql` | Attribution d'une base et d'un rôle par application, limites de connexions et de durée |
| `repeter-montee-majeure.sh` | Répétition d'une montée de version majeure sur une copie restaurée (DAT-08) |
| `simulation.sh` | Installation de l'opérateur sur la grappe simulée (images figées, `versions.lock`) |

## Constat du 2026-12-07 : reprise de l'ancien primaire

`attribuer-base.sql` retirait `CONNECT` à PUBLIC sur **toutes** les bases, `postgres` comprise. Après la perte
du primaire, l'ancien primaire ne pouvait plus se resynchroniser (`pg_rewind` se connecte à `postgres` sous
`streaming_replica` : « permission denied for database postgres ») et restait à 0/1 indéfiniment. Correction :
les rôles de l'opérateur (`streaming_replica`, `cnpg_pooler_pgbouncer`) gardent `CONNECT` sur `postgres`, et
rien d'autre. Essai « primaire tué sous écritures » : réussi après correction (5/5, 2026-12-07).

## Réserves des vérifications indépendantes (2026-12-07)

- **DAT-02** : le modèle dédié est instancié et éprouvé (3 instances sur 3 nœuds, une seule base, même
  durabilité). Rien ne route encore une donnée de santé vers une grappe dédiée (le choix ne connaît que la
  classe de service) : à faire dans le moteur (T2-11), avec le blocage des données de santé tant que JUR-04
  n'est pas attesté (D8).
- **DAT-04** : connexions et durée de requête appliquées par le serveur ; la **taille** est déclarée
  (`plateforme.limites_bases`) mais n'est pas appliquée (PostgreSQL n'offre pas de limite dure) ni
  surveillée : contrôleur de taille testé, ou décision MOA acceptant la déclaration (ENG-11). Le mutualiseur
  couvre la grappe de référence ; un mutualiseur par grappe issue d'une scission relève du moteur (T2-11). Le
  service `-rw` direct reste joignable : non testé.
- **DAT-05** : seule la décision de scission (seuils 100 bases, 70 % du disque, latence) est prouvée ;
  l'exécution de la scission relève du moteur (T2-11). Reste « à faire ».
- **DAT-08** : la répétition se fait par sauvegarde logique et restauration (les images figées ne portent
  pas les binaires des deux versions, `pg_upgrade` n'est donc pas utilisé). Le chemin de production réel
  (opérateur) n'est pas répété. L'image de l'ancienne version (`postgres:17`, par étiquette) n'est ni dans
  `versions.lock` ni dans une ADR : décision MOA (ENG-11).
