-- 0007 — CNT-01, E-32 §4, SEC-07 : au moins DEUX super-administrateurs nominatifs (contracts/droits.yaml,
-- « minimum_titulaires: 2 »). La base refuse tout retrait de rôle ou toute suspension qui ferait descendre leur
-- nombre sous 2 (le compte de secours ne compte pas). Les retraits concurrents sont sérialisés (verrou de
-- transaction) : deux retraits simultanés ne peuvent pas passer chacun en croyant l'autre absent.

CREATE FUNCTION super_administrateurs_restants(p_exclu uuid) RETURNS bigint
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT count(DISTINCT u.id) FROM utilisateurs u
    JOIN appartenances a ON a.utilisateur_id = u.id
   WHERE a.role = 'super_administrateur' AND a.organisation_id IS NULL AND a.supprime_le IS NULL
     AND u.etat = 'ACTIF' AND u.supprime_le IS NULL AND u.sujet_oidc <> 'secours:compte-de-secours'
     AND (p_exclu IS NULL OR u.id <> p_exclu)
$$;

CREATE FUNCTION garder_deux_titulaires() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cible uuid;
  etait_titulaire boolean;
BEGIN
  IF TG_TABLE_NAME = 'appartenances' THEN
    etait_titulaire := OLD.role = 'super_administrateur' AND OLD.organisation_id IS NULL
                       AND OLD.supprime_le IS NULL AND NEW.supprime_le IS NOT NULL;
    cible := OLD.utilisateur_id;
  ELSE
    etait_titulaire := OLD.etat = 'ACTIF' AND OLD.supprime_le IS NULL
                       AND (NEW.etat <> 'ACTIF' OR NEW.supprime_le IS NOT NULL)
                       AND EXISTS (SELECT 1 FROM appartenances a WHERE a.utilisateur_id = OLD.id
                                     AND a.role = 'super_administrateur' AND a.organisation_id IS NULL
                                     AND a.supprime_le IS NULL);
    cible := OLD.id;
  END IF;
  IF etait_titulaire THEN
    PERFORM pg_advisory_xact_lock(7260100);
    IF super_administrateurs_restants(cible) < 2 THEN
      RAISE EXCEPTION 'au moins deux super-administrateurs nominatifs sont requis (CNT-01, E-32)'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER appartenances_deux_titulaires BEFORE UPDATE ON appartenances
  FOR EACH ROW EXECUTE FUNCTION garder_deux_titulaires();
CREATE TRIGGER utilisateurs_deux_titulaires BEFORE UPDATE ON utilisateurs
  FOR EACH ROW EXECUTE FUNCTION garder_deux_titulaires();
