-- 0110 — D33, E-36 (SVC-07, SVC-11, SVC-12) : pont de courriel vers l'extérieur — réglages. Tables nouvelles seulement
-- (ENG-09). Le pont est DÉSACTIVÉ par défaut : aucune ligne ici ne l'ouvre à elle seule (il faut en plus la configuration
-- du MOA, fournie à l'exécution, et le service « bridge » actif ; docs/exploitation/pont-courriel.md).
-- • pont_courriel_organisations : activation par organisation (opt-in, jamais par défaut) et quota quotidien. Le quota
--   n'a AUCUNE valeur par défaut : l'opérateur le pose en activant l'organisation (valeur sans source du MOA).
-- • pont_alias : l'alias externe de chaque boîte interne (E-36 n° 1). La boîte interne n'est jamais écrite dans un
--   message sortant ; seul l'alias l'est.
-- • pont_courriel_arrets : arrêt immédiat en cas d'abus, par région (INV-08 : une région arrête son propre pont sans
--   attendre la région d'écriture) — global (organisation_id nul) ou pour une organisation. Une ligne sans `leve_le`
--   est un arrêt en vigueur.
CREATE TABLE pont_courriel_organisations (
  organisation_id uuid PRIMARY KEY REFERENCES organisations (id),
  actif boolean NOT NULL DEFAULT false,
  quota_jour integer NOT NULL CHECK (quota_jour >= 1),
  motif text CHECK (motif IS NULL OR length(motif) BETWEEN 1 AND 500),
  decide_par text NOT NULL CHECK (length(decide_par) BETWEEN 1 AND 200),
  decide_le timestamptz NOT NULL DEFAULT now(),
  maj_le timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER pont_courriel_organisations_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON pont_courriel_organisations
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();

CREATE TABLE pont_alias (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  -- Adresse interne en minuscules ; le domaine interne n'est pas figé dans le code (DNS-01).
  boite_interne text NOT NULL UNIQUE CHECK (length(boite_interne) <= 254
    AND boite_interne ~ '^[a-z0-9._+-]{1,64}@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'),
  -- Partie locale de l'alias externe : « utilisateur.domaine » ; l'adresse complète est alias_local@<domaine du relais>.
  alias_local text NOT NULL UNIQUE CHECK (alias_local ~ '^[a-z0-9][a-z0-9._+-]{0,63}$'),
  cree_par text NOT NULL CHECK (length(cree_par) BETWEEN 1 AND 200),
  cree_le timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pont_alias_organisation ON pont_alias (organisation_id);
CREATE TRIGGER pont_alias_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON pont_alias
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();

CREATE TABLE pont_courriel_arrets (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  region text NOT NULL DEFAULT region_locale() CHECK (length(region) BETWEEN 1 AND 63),
  organisation_id uuid REFERENCES organisations (id),
  motif text NOT NULL CHECK (length(motif) BETWEEN 10 AND 500),
  decide_par text NOT NULL CHECK (length(decide_par) BETWEEN 1 AND 200),
  decide_le timestamptz NOT NULL DEFAULT now(),
  leve_par text CHECK (leve_par IS NULL OR length(leve_par) BETWEEN 1 AND 200),
  leve_le timestamptz,
  CONSTRAINT pont_arrets_levee_complete CHECK ((leve_par IS NULL) = (leve_le IS NULL))
);
-- Un seul arrêt en vigueur par région et par portée (global, ou une organisation).
CREATE UNIQUE INDEX pont_arrets_en_vigueur ON pont_courriel_arrets
  (region, coalesce(organisation_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE leve_le IS NULL;

GRANT SELECT, INSERT, UPDATE ON pont_courriel_organisations, pont_alias, pont_courriel_arrets TO souverain_app;
