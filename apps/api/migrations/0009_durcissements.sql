-- 0009 — durcissements après revérification (ajout seul, ENG-09).
-- SEC-07 (S2) : une révocation de session de secours est définitive — le rôle applicatif, qui peut poser
-- revoque_le, ne peut plus le remettre à vide (une session révoquée par une cérémonie redevenait valable).
CREATE TRIGGER sessions_secours_revocation BEFORE UPDATE ON sessions_secours
  FOR EACH ROW EXECUTE FUNCTION revocation_definitive();

-- CNT-01 (S3) : un rôle de la plateforme n'appartient qu'à un compte du realm « plateforme » (un compte du
-- portail des locataires ne peut ni le recevoir ni compter parmi les deux super-administrateurs exigés).
CREATE FUNCTION role_dans_son_realm() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE r text;
BEGIN
  SELECT u.realm INTO r FROM utilisateurs u WHERE u.id = NEW.utilisateur_id;
  IF (NEW.role IN ('super_administrateur', 'operateur', 'support', 'auditeur')) <> (r = 'plateforme') THEN
    RAISE EXCEPTION 'rôle % refusé pour un compte du realm %', NEW.role, r USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER appartenances_realm BEFORE INSERT ON appartenances
  FOR EACH ROW EXECUTE FUNCTION role_dans_son_realm();

CREATE OR REPLACE FUNCTION super_administrateurs_restants(p_exclu uuid) RETURNS bigint
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT count(DISTINCT u.id) FROM utilisateurs u
    JOIN appartenances a ON a.utilisateur_id = u.id
   WHERE a.role = 'super_administrateur' AND a.organisation_id IS NULL AND a.supprime_le IS NULL
     AND u.etat = 'ACTIF' AND u.supprime_le IS NULL AND u.realm = 'plateforme'
     AND u.sujet_oidc <> 'secours:compte-de-secours'
     AND (p_exclu IS NULL OR u.id <> p_exclu)
$$;

-- ADM-06 (S4b) : dernier rang recopié vers l'ancre hors site. Une copie amputée de ses derniers segments sur le
-- site de sauvegarde est détectée (et non recopiée en silence). Le rang ne fait que croître.
CREATE TABLE ancre_audit (
  id smallint PRIMARY KEY CHECK (id = 1),
  dernier_rang bigint NOT NULL CHECK (dernier_rang >= 0),
  maj_le timestamptz NOT NULL DEFAULT now()
);
INSERT INTO ancre_audit (id, dernier_rang) VALUES (1, 0);
CREATE FUNCTION ancre_croissante() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.dernier_rang < OLD.dernier_rang THEN
    RAISE EXCEPTION 'ADM-06 : le rang ancré ne recule pas' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ancre_audit_croissante BEFORE UPDATE ON ancre_audit FOR EACH ROW EXECUTE FUNCTION ancre_croissante();
CREATE TRIGGER ancre_audit_logique BEFORE DELETE ON ancre_audit FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
GRANT SELECT, UPDATE (dernier_rang, maj_le) ON ancre_audit TO souverain_app;
