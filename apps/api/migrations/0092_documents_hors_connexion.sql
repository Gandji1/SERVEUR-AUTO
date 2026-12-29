-- 0092 — T4-07 (CLI-30, CLI-32) : documents versionnés qu'un site écrit par le SDK de synchronisation. La SOURCE tranche :
-- une écriture n'est appliquée que si le client avait vu la version courante (`base`), sinon elle est un conflit rendu
-- au client, qui la garde (CLI-24). Une suppression laisse une pierre tombale (version conservée, jamais réutilisée).
CREATE TABLE documents_hors_connexion (
  application_id uuid NOT NULL REFERENCES applications (id),
  cle text NOT NULL CHECK (cle ~ '^[A-Za-z0-9._~:@/-]{1,200}$'),
  version integer NOT NULL CHECK (version >= 1),
  valeur jsonb,
  supprime boolean NOT NULL DEFAULT false,
  maj_le timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (application_id, cle),
  CHECK (supprime = (valeur IS NULL)),
  CHECK (valeur IS NULL OR octet_length(valeur::text) <= 262144)
);

-- La version d'un document ne recule jamais, même en SQL direct.
CREATE FUNCTION documents_hors_connexion_version_croissante() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.version <= OLD.version THEN
    RAISE EXCEPTION 'T4-07 : la version d''un document hors connexion ne peut que croître' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER documents_hors_connexion_version BEFORE UPDATE ON documents_hors_connexion
  FOR EACH ROW EXECUTE FUNCTION documents_hors_connexion_version_croissante();
CREATE TRIGGER documents_hors_connexion_sans_suppression BEFORE DELETE ON documents_hors_connexion
  FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

GRANT SELECT, INSERT, UPDATE ON documents_hors_connexion TO souverain_app;
