# Service « File applicative »

- Variables d'environnement (contrat stable, §10.4) : QUEUE_URL
- Contenu : Files sur Valkey (reconstructibles) ou tables de la base (durables).
- Quota : Celui du cache ou de la base qui la porte.
- Remarque : Choisir la base pour toute tâche qui ne doit pas être perdue.
- Exemple exécutable : `exemples/file.mjs` (Node 26, sans dépendance ; lit les variables ci-dessus).
