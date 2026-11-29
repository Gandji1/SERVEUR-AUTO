# Aperçu local de SouverainNet

Ce que l'aperçu montre aujourd'hui :
- le **panneau d'administration** (React), encore alimenté par des données de démonstration : son
  branchement à l'API est le ticket T1-10, après l'identité Keycloak (T1-09) ;
- le **plan de contrôle réel** (API NestJS, PostgreSQL 18.6, Valkey 9.2.1), appelable avec le jeton de
  démonstration affiché au démarrage.

Tout écoute sur `127.0.0.1` uniquement, en profil `dev`. Rien n'est exposé au réseau.

## Prérequis sur votre machine

- Linux ou macOS (sous Windows : WSL 2) ;
- Docker démarré ;
- Node.js 26 (`node --version` doit afficher v26) ;
- Git, et environ 3 Go d'espace disque libre.

## Étapes

1. Récupérer le dépôt (branche `master`) :
   ```bash
   git clone https://github.com/Gandji1/SERVEUR-AUTO.git
   ```
2. Entrer dans le dossier et installer les dépendances :
   ```bash
   cd SERVEUR-AUTO && npm ci --no-audit --no-fund
   ```
3. Lancer l'aperçu (bases réelles, API, panneau) :
   ```bash
   infra/dev/apercu.sh
   ```
4. Ouvrir le panneau dans le navigateur : <http://127.0.0.1:5173/>
5. Essayer l'API : la console affiche l'identifiant d'une organisation et un jeton `snk_…` (valable 24 h).
   ```bash
   curl -s http://127.0.0.1:5173/api/v1/organizations/<ORGANISATION> -H "Authorization: Bearer <JETON>"
   ```
6. Arrêter : `Ctrl+C`, puis retirer les conteneurs :
   ```bash
   infra/dev/apercu.sh arreter
   ```

Les données de l'aperçu sont éphémères : elles disparaissent avec les conteneurs.
