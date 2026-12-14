# Service « Cache »

- Variables d'environnement (contrat stable, §10.4) : CACHE_URL
- Contenu : Instance Valkey, clés préfixées par locataire et application (DAT-17).
- Quota : `spec.services.cache.memory`.
- Remarque : Aucune durabilité : le cache est reconstructible.
- Exemple exécutable : `exemples/cache.mjs` (Node 26, sans dépendance ; lit les variables ci-dessus).
