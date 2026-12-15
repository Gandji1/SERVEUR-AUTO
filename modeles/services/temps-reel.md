# Service « Temps réel »

- Variables d'environnement (contrat stable, §10.4) : (aucune)
- Contenu : Connexions WebSocket routées par les passerelles ; la route déclare `websocket`.
- Quota : Débit et processus : `spec.limits`.
- Remarque : Sans déclaration, une demande de mise à niveau WebSocket est refusée (400).
- Exemple exécutable : `exemples/temps-reel.mjs` (Node 26, sans dépendance ; lit les variables ci-dessus).
