-- 0107 — APP-03, APP-05 : correspondance « commit Git construit → image publiée ». Une source `git` du manifeste est
-- résolue en l'image construite pour ce commit (domaine/construction-git.ts) ; sans ligne ici, aucun déploiement depuis ce
-- commit. Table nouvelle seulement (ENG-09), en ajout seul : un commit construit ne se réécrit pas (reproductibilité) ;
-- une nouvelle version du code est un nouveau commit.
-- Aucun jeton de lecture du dépôt, aucune clé : seulement des désignations (organisation, dépôt, commit, empreinte).
CREATE TABLE constructions (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  depot_git text NOT NULL CHECK (depot_git ~ '^[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$' AND length(depot_git) <= 200),
  commit_git text NOT NULL CHECK (commit_git ~ '^[0-9a-f]{40}$'),
  fichier_construction text NOT NULL CHECK (fichier_construction ~ '^[A-Za-z0-9._/-]{1,200}$' AND fichier_construction !~ '(^|/)\.\.?(/|$)'),
  depot text NOT NULL CHECK (length(depot) BETWEEN 3 AND 300),
  empreinte text NOT NULL CHECK (empreinte ~ '^sha256:[0-9a-f]{64}$'),
  construit_par text NOT NULL CHECK (length(construit_par) BETWEEN 1 AND 200),
  construit_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT constructions_unique UNIQUE (organisation_id, depot_git, commit_git, fichier_construction),
  -- L'image construite est dans le dépôt de l'organisation ; la jointure avec le journal des publications l'atteste.
  CONSTRAINT constructions_publiee FOREIGN KEY (depot, empreinte) REFERENCES images_publiees (depot, empreinte)
);
CREATE INDEX constructions_image ON constructions (depot, empreinte);
GRANT SELECT, INSERT (organisation_id, depot_git, commit_git, fichier_construction, depot, empreinte, construit_par) ON constructions TO souverain_app;
CREATE FUNCTION constructions_ajout_seul() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'constructions : ajout seul (APP-05)' USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE TRIGGER constructions_immuable BEFORE UPDATE OR DELETE ON constructions FOR EACH ROW EXECUTE FUNCTION constructions_ajout_seul();
CREATE TRIGGER constructions_sans_vidage BEFORE TRUNCATE ON constructions FOR EACH STATEMENT EXECUTE FUNCTION constructions_ajout_seul();
