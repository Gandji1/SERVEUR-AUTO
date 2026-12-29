-- 0104 — T5-02 (SVC-02) : correction de 0102 (ENG-09 : 0102 est commitée et ne se modifie pas ; CREATE OR REPLACE, aucune
-- suppression). Le contrôle de chemin de redirections_valides() ne refusait « // » que répété deux fois : une adresse
-- « https://hôte//autre.exemple/x » passait. Désormais : aucune barre doublée, aucun segment « . » ni « .. » dans le chemin.
CREATE OR REPLACE FUNCTION redirections_valides(uris text[]) RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT cardinality(uris) BETWEEN 1 AND 5
     AND NOT EXISTS (SELECT 1 FROM unnest(uris) u
                      WHERE u IS NULL OR length(u) > 512
                         OR u !~ '^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+(/[A-Za-z0-9._~/-]*)?$'
                         OR substring(u FROM 9) ~ '//'
                         OR substring(u FROM 9) ~ '(^|/)\.\.?(/|$)')
$$;
