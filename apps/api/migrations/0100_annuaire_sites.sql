-- 0100 — T5-02 (SVC-01) : annuaire et recherche interne des sites actifs. Tables et fonctions nouvelles seulement
-- (ENG-09). Une ligne existe SEULEMENT si le locataire a consenti à l'indexation (consenti_par, consenti_le) : le
-- retrait supprime la ligne, donc toute donnée indexée (titre, catégorie, mots-clés déclarés). L'annuaire ne lit jamais
-- le contenu d'un site : seuls les champs déclarés par le locataire sont indexés (ADR-26 : texte intégral PostgreSQL).

-- Normalisation : accents repliés puis minuscules (la base est en collation C : lower() ne touche pas aux accents), identique à l'indexation et à la requête (« école » = « ecole »).
CREATE FUNCTION annuaire_normaliser(t text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT lower(translate(coalesce(t, ''), 'àâäáãåçèéêëìíîïñòóôöõùúûüýÿÀÂÄÁÃÅÇÈÉÊËÌÍÎÏÑÒÓÔÖÕÙÚÛÜÝ',
                                         'aaaaaaceeeeiiiinooooouuuuyyAAAAAACEEEEIIIINOOOOOUUUUY'))
$$;

CREATE FUNCTION annuaire_vecteur(titre text, categorie text, mots text[]) RETURNS tsvector LANGUAGE sql IMMUTABLE
  PARALLEL SAFE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT setweight(to_tsvector('simple', annuaire_normaliser(titre)), 'A')
      || setweight(to_tsvector('simple', annuaire_normaliser(categorie)), 'B')
      || setweight(to_tsvector('simple', annuaire_normaliser(array_to_string(mots, ' '))), 'B')
$$;

-- 0 à 10 mots-clés de 2 à 30 caractères, sans caractère de contrôle ni virgule.
CREATE FUNCTION annuaire_mots_valides(mots text[]) RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT cardinality(mots) BETWEEN 0 AND 10
     AND NOT EXISTS (SELECT 1 FROM unnest(mots) m
                      WHERE m IS NULL OR length(m) NOT BETWEEN 2 AND 30 OR m ~ '[[:cntrl:],]')
$$;

CREATE TABLE annuaire_sites (
  application_id uuid PRIMARY KEY REFERENCES applications (id),
  titre text NOT NULL CHECK (length(titre) BETWEEN 2 AND 100 AND titre !~ '[[:cntrl:]]'),
  categorie text NOT NULL CHECK (categorie ~ '^[a-z][a-z0-9-]{1,39}$'),
  mots_cles text[] NOT NULL CHECK (annuaire_mots_valides(mots_cles)),
  consenti_par text NOT NULL CHECK (length(consenti_par) BETWEEN 1 AND 200),
  consenti_le timestamptz NOT NULL DEFAULT now(),
  maj_le timestamptz NOT NULL DEFAULT now(),
  vecteur tsvector GENERATED ALWAYS AS (annuaire_vecteur(titre, categorie, mots_cles)) STORED
);
CREATE INDEX annuaire_sites_vecteur ON annuaire_sites USING gin (vecteur);
CREATE INDEX annuaire_sites_categorie ON annuaire_sites (categorie);

GRANT SELECT, INSERT, UPDATE, DELETE ON annuaire_sites TO souverain_app;
