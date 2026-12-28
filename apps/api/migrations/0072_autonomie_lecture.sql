-- 0072 — T3-06 (OBS-11) : le plan de contrôle exporte périodiquement les mesures d'autonomie (apps/api/src/outils/exporter-autonomie.ts)
-- avec le rôle APPLICATIF, qui n'a AUCUN droit sur la vue supervision_actions (migration 0056, lecture réservée au rôle du tableau
-- de bord : tests/integration/actions-automatiques.test.ts). Ce droit n'est donc pas accordé : une fonction SECURITY DEFINER, qui ne
-- rend que le NOMBRE d'entrées par catégorie (aucune ligne, aucun contenu), lit la vue — source unique des catégories (INV-05).
-- Aucune table modifiée, aucun DROP (ENG-09).
CREATE FUNCTION supervision_actions_par_categorie() RETURNS TABLE (categorie text, n bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT s.categorie, count(*) FROM public.supervision_actions s GROUP BY s.categorie
$$;
REVOKE ALL ON FUNCTION supervision_actions_par_categorie() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION supervision_actions_par_categorie() TO souverain_app;
