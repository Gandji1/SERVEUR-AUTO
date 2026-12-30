-- Route de passerelle du PORTAIL DES CLIENTS (D32, décision de l'utilisateur, à signer) : le lien public que les clients reçoivent.
-- Même mécanisme que route-panneau.sql : la passerelle sert ce que le REGISTRE décrit (PKI-07), la route est une ligne de
-- `routes_passerelle` que apps/api/src/domaine/passerelles.ts transforme en bloc Caddy. Le service amont est le MÊME que celui du panneau
-- (image infra/images/panneau : portail.html et le relais /api) ; ce que l'hôte laisse passer est décidé PAR LA PASSERELLE, pas par l'amont :
-- avec PASSERELLE_PORTAIL_CLIENTS_HOTE posée (rôle plateforme), le bloc généré refuse (404) tout ce qui n'est pas le portail ou ses routes
-- d'API (jamais la console, jamais une route de plateforme), et la racine sert portail.html. Sans cette variable la route ne sert RIEN de
-- sûr : ne poser cette ligne qu'avec l'installateur (rôle plateforme, inventaire `portail_clients`).
--
-- Usage (valeurs de l'exploitation ; aucune n'est dans le dépôt) :
--   psql "$SOUVERAIN_PG_MIGRATION" -v ON_ERROR_STOP=1 -v nom=portail.<domaine> -v amont=<adresse du Service souverain-panneau>:8080 \
--        -v region=<région> -f infra/passerelle/route-portail.sql
-- Rejouable : une route existante n'est ni modifiée ni dupliquée.
--
-- Valeurs sans source dans le TDR, posées au plus juste (décisions du MOA, comme route-panneau.sql) : niveau CRS 2, corps de requête
-- 1 Mio (le dépôt d'une archive va par URL présignée vers le stockage, pas par ce relais), 600 requêtes par minute et par adresse,
-- WebSocket refusé (le portail n'en a pas besoin). Joignabilité de l'amont depuis les passerelles : non vérifiée.
INSERT INTO routes_passerelle (nom, region, amont, niveau_crs, websocket, corps_max_octets, debit_par_minute)
VALUES (:'nom', :'region', :'amont', 2, false, 1048576, 600)
ON CONFLICT (nom) DO NOTHING;
