-- OBS-12 : rôle de lecture du tableau de bord Grafana sur le journal d'audit. À exécuter UNE FOIS par le propriétaire de la base,
-- APRÈS la migration 0056, avec le mot de passe tiré du coffre (jamais écrit ici ni dans le dépôt) :
--   psql -v mot_de_passe="'<tiré du coffre>'" -f journal-audit-lecteur.sql
-- Le rôle ne lit QUE la vue supervision_actions (nature des actions, sans contenu avant/après ni adresse).
CREATE ROLE souverain_supervision LOGIN PASSWORD :mot_de_passe NOSUPERUSER NOCREATEDB NOCREATEROLE;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM souverain_supervision;
GRANT SELECT ON supervision_actions TO souverain_supervision;
