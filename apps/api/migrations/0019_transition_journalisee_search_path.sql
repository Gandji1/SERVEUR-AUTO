-- 0019 — ADM-13 : la fonction du déclencheur de la migration 0018 épingle son search_path (pg_temp en dernier),
-- comme toute fonction du schéma. La migration 0018 n'est pas modifiée (migration commitée).
ALTER FUNCTION noms_transition_journalisee() SET search_path = pg_catalog, public, pg_temp;
