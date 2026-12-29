-- 0105 — APP-05, SEC-11, E-28 §3 (« images re-signées après contrôle à l'entrée du registre ») : journal des images
-- de locataires PUBLIÉES, c'est-à-dire poussées au registre interne dans le dépôt de leur organisation, analysées
-- (SBOM, vulnérabilités) puis signées par la plateforme. Table nouvelle seulement (ENG-09), en ajout seul : une image
-- publiée ne se réécrit pas, une nouvelle publication de la même empreinte est sans effet (INV-07).
-- Aucune clé, aucun jeton, aucun contenu d'image : l'empreinte désigne l'image, la clé n'est désignée que par sa somme.
CREATE TABLE images_publiees (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  depot text NOT NULL CHECK (length(depot) BETWEEN 3 AND 300),
  empreinte text NOT NULL CHECK (empreinte ~ '^sha256:[0-9a-f]{64}$'),
  sbom_sha256 text NOT NULL CHECK (sbom_sha256 ~ '^[0-9a-f]{64}$'),
  resultat_analyse jsonb NOT NULL CHECK (jsonb_typeof(resultat_analyse) = 'object'),
  cle_signature text NOT NULL CHECK (cle_signature ~ '^[0-9a-f]{64}$'),
  publie_par text NOT NULL CHECK (length(publie_par) BETWEEN 1 AND 200),
  publie_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT images_publiees_unique UNIQUE (depot, empreinte),
  -- Le premier segment du dépôt est l'identifiant de l'organisation (APP-03) : vérifié par le code, rappelé ici.
  CONSTRAINT images_publiees_depot_organise CHECK (depot ~ '^[a-z0-9][a-z0-9._-]*/.+$')
);
CREATE INDEX images_publiees_organisation ON images_publiees (organisation_id, publie_le DESC);
GRANT SELECT, INSERT (organisation_id, depot, empreinte, sbom_sha256, resultat_analyse, cle_signature, publie_par) ON images_publiees TO souverain_app;
CREATE FUNCTION images_publiees_ajout_seul() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'images_publiees : ajout seul (APP-05)' USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE TRIGGER images_publiees_immuable BEFORE UPDATE OR DELETE ON images_publiees FOR EACH ROW EXECUTE FUNCTION images_publiees_ajout_seul();
CREATE TRIGGER images_publiees_sans_vidage BEFORE TRUNCATE ON images_publiees FOR EACH STATEMENT EXECUTE FUNCTION images_publiees_ajout_seul();
