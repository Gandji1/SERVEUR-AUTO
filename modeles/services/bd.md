# Service « Base de données »

- Variables d'environnement (contrat stable, §10.4) : DATABASE_URL
- Contenu : Base dédiée à l'application (PostgreSQL ou MariaDB), chiffrement en transit.
- Quota : `spec.services.database.quota` (ex. `5Gi`) ; au-delà, la base passe en lecture seule (E-30).
- Remarque : Le moteur est déclaré dans `spec.services.database.engine`. SQLite est exclu des classes Argent et Or (DAT-07).
- Exemple exécutable : `exemples/bd.mjs` (Node 26, sans dépendance ; lit les variables ci-dessus).
