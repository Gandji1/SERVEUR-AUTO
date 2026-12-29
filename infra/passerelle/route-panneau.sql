-- Route de passerelle du panneau d'administration (apps/web, image infra/images/panneau). La passerelle sert ce que
-- le REGISTRE décrit (PKI-07, E-14 §1) : la route du panneau est donc une ligne de `routes_passerelle`, que
-- apps/api/src/domaine/passerelles.ts transforme en bloc Caddy (TLS, en-têtes, pare-feu CRS, débit) à chaque tour.
-- On n'écrit jamais ce bloc à la main. Les sites des locataires y entrent par la création d'application ; le panneau,
-- lui, est posé UNE fois par l'exploitation, avec le rôle PROPRIÉTAIRE des tables : d'après les migrations 0040 et 0044,
-- le rôle applicatif n'a le droit d'insérer que les colonnes des sites d'application (non rejoué ici).
--
-- Usage (valeurs de l'exploitation ; aucune n'est dans le dépôt) :
--   psql "$SOUVERAIN_PG_MIGRATION" -v ON_ERROR_STOP=1 -v nom=admin.<domaine> -v amont=<adresse du Service souverain-panneau>:8080 \
--        -v region=<région> -f infra/passerelle/route-panneau.sql
--   nom     nom complet servi (celui de SOUVERAIN_PANNEAU_ORIGINE, sans le schéma https://) ;
--   amont   adresse IP littérale et port : l'adresse ClusterIP du Service souverain-panneau (kubectl get svc), jamais un nom ;
--   region  région dont les passerelles servent ce nom.
-- Rejouable : une route existante n'est ni modifiée ni dupliquée.
--
-- Valeurs sans source dans le TDR, posées au plus juste et listées dans les décisions du MOA : niveau CRS 2 (valeur par
-- défaut de la table), corps de requête 1 Mio (le panneau n'envoie que du JSON court), 600 requêtes par minute et par
-- adresse (valeur par défaut de la table, A3 en attente), WebSocket autorisé (notifications /api/v1/events, ADM-10).
--
-- ATTENTION, décision du MOA : le panneau est « jamais public » (infra/reseau/flux-publics.yaml : réseau de gestion ou
-- VPN seulement). Les passerelles de la région écoutent sur 443 pour tout le monde : poser cette route expose le
-- panneau aux mêmes adresses que les sites. Tant que la restriction par adresse source n'est pas décidée, n'exposer le
-- panneau que par `kubectl port-forward` ou le VPN, sans cette route. Joignabilité de l'amont depuis les passerelles :
-- non vérifiée.
INSERT INTO routes_passerelle (nom, region, amont, niveau_crs, websocket, corps_max_octets, debit_par_minute)
VALUES (:'nom', :'region', :'amont', 2, true, 1048576, 600)
ON CONFLICT (nom) DO NOTHING;
