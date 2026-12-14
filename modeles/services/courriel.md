# Service « Courriel »

- Variables d'environnement (contrat stable, §10.4) : SMTP_URL
- Contenu : Relais interne de notification ; l'envoi vers l'extérieur est une option soumise à décision.
- Quota : Débit limité contre le spam et l'abus (EXP-04).
- Remarque : Non vérifié : le relais interne (Stalwart, ADR-48) n'est pas livré par ce ticket.
- Exemple exécutable : `exemples/courriel.mjs` (Node 26, sans dépendance ; lit les variables ci-dessus).
