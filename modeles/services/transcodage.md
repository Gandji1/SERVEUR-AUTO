# Service « Transcodage »

- Variables d'environnement (contrat stable, §10.4) : MEDIA_API_URL, MEDIA_TOKEN
- Contenu : Tâches FFmpeg isolées, profils 240p à 1080p, segments HLS, priorité basse.
- Quota : File à concurrence bornée (2 transcodages simultanés) : la plateforme ne manque jamais de processeur pour les sites (APP-07).
- Remarque : Au-delà de la borne, les tâches attendent en file ; la file pleine refuse.
- Exemple exécutable : `exemples/transcodage.mjs` (Node 26, sans dépendance ; lit les variables ci-dessus).
