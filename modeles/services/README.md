# Services offerts aux applications (TDR §10.4, APP-07)

Un fichier par service (`<service>.md`) et un exemple exécutable (`exemples/<service>.mjs`, Node 26, sans dépendance).
Les noms de variables d'environnement sont un contrat stable : `tests/sites/services-reels.test.ts` les compare au tableau
du §10.4 du TDR et au catalogue (`apps/api/src/domaine/services-application.ts`).

## Ce qui est vérifié, et contre quoi (T2-13)

| Service | Exemple | Exécuté contre | État |
|---|---|---|---|
| Base de données | `bd.mjs` | PostgreSQL réel du banc : l'exemple lit `DATABASE_URL` ; un client pg ouvre la même URL | vérifié ; l'exemple n'ouvre PAS de connexion (le pilote relève de l'application) |
| Objets | `objets.mjs` | Garage réel (v2.6.0, image figée, une instance, docker local) : PUT puis GET signés en v4 ; clé fausse refusée | vérifié ; réplication à trois : `tests/grappe/objets.test.ts` |
| Cache | `cache.mjs` | Valkey réel du banc : SET puis GET | vérifié |
| File | `file.mjs` | Valkey réel du banc : LPUSH puis RPOP | vérifié ; file durable sur base : non couverte |
| Temps réel | `temps-reel.mjs` | processus réel, mise à niveau WebSocket (101) | vérifié |
| Courriel | `courriel.mjs` | Mailpit (vrai serveur SMTP, docker local) : le message est reçu et relu | **non vérifié sur le relais interne** (Stalwart, ADR-48, non livré) |
| Transcodage | `transcodage.mjs` | double HTTP : forme de la requête seulement (POST `/taches`, jeton, profil) | **non vérifié** : l'API de transcodage n'est pas livrée ; FFmpeg réel et file bornée : `tests/sites/services.test.ts` |

Variables facultatives des exemples, hors contrat : `CACHE_PREFIXE`, `S3_REGION` (défaut `souverain`), `PORT`, `EXEMPLE_UNIQUE`.
