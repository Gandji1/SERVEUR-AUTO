# Service « Objets »

- Variables d'environnement (contrat stable, §10.4) : S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY
- Contenu : Compartiment privé sur Garage ; envois par URL présignées de courte durée (DAT-10), quarantaine et antivirus avant publication (SEC-13).
- Quota : `spec.services.objects.quota` et `maxFileSize`.
- Remarque : Un fichier n'est jamais exécuté ni servi tel quel : type sûr, téléchargement forcé.
- Exemple exécutable : `exemples/objets.mjs` (Node 26, sans dépendance ; lit les variables ci-dessus).
