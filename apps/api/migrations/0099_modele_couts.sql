-- 0099 — modèle de coûts publié et coûts réels saisis (FIN-05, T5-07). Tables nouvelles seulement (ENG-09). Comme les tarifs,
-- une version publiée est figée ; les coûts réels (factures de fournisseurs, relevés) sont saisis en ajout seul pour
-- RAPPROCHER le modèle de la réalité chaque mois. Aucun montant n'est fourni ici : les valeurs viennent du MOA.

CREATE TABLE modeles_couts (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  version integer NOT NULL UNIQUE CHECK (version >= 1),
  effet_mois date NOT NULL CHECK (date_trunc('month', effet_mois) = effet_mois),
  devise text NOT NULL,
  libelle text NOT NULL,
  cree_par text NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE modeles_couts ADD CONSTRAINT modeles_couts_sans_secret
  CHECK (sans_secret(jsonb_build_array(devise, libelle, cree_par)) AND devise ~ '^[A-Z]{3}$'
    AND length(libelle) BETWEEN 1 AND 200 AND length(cree_par) BETWEEN 1 AND 200) NOT VALID;
ALTER TABLE modeles_couts VALIDATE CONSTRAINT modeles_couts_sans_secret;
CREATE TRIGGER modeles_couts_creation BEFORE INSERT ON modeles_couts FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER modeles_couts_immuable BEFORE UPDATE ON modeles_couts FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER modeles_couts_logique BEFORE DELETE ON modeles_couts FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER modeles_couts_sans_vidage BEFORE TRUNCATE ON modeles_couts FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

-- Une ligne de coût mensuel. nature « fixe » : indépendante de l'usage ; « variable » : proportionnelle à l'usage du
-- locataire (énergie, par exemple). cle_repartition : grandeur mesurée qui répartit le coût entre locataires
-- (« egale » : à parts égales entre les locataires facturés du mois).
CREATE TABLE modeles_couts_lignes (
  modele_id uuid NOT NULL REFERENCES modeles_couts (id),
  rang integer NOT NULL CHECK (rang >= 1),
  categorie text NOT NULL CHECK (categorie IN ('energie', 'amortissement_materiel', 'liaisons', 'personnel', 'pieces', 'audits')),
  libelle text NOT NULL,
  montant_mensuel bigint NOT NULL CHECK (montant_mensuel >= 0),
  nature text NOT NULL CHECK (nature IN ('fixe', 'variable')),
  cle_repartition text NOT NULL CHECK (cle_repartition IN ('egale', 'processeur', 'memoire', 'stockage', 'trafic')),
  PRIMARY KEY (modele_id, rang)
);
ALTER TABLE modeles_couts_lignes ADD CONSTRAINT modeles_couts_lignes_sans_secret
  CHECK (sans_secret(to_jsonb(libelle)) AND length(libelle) BETWEEN 1 AND 200) NOT VALID;
ALTER TABLE modeles_couts_lignes VALIDATE CONSTRAINT modeles_couts_lignes_sans_secret;
CREATE TRIGGER modeles_couts_lignes_meme_transaction BEFORE INSERT ON modeles_couts_lignes FOR EACH ROW
  EXECUTE FUNCTION facturation_enfant_meme_transaction('modeles_couts', 'modele_id');
CREATE TRIGGER modeles_couts_lignes_immuable BEFORE UPDATE ON modeles_couts_lignes FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER modeles_couts_lignes_logique BEFORE DELETE ON modeles_couts_lignes FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER modeles_couts_lignes_sans_vidage BEFORE TRUNCATE ON modeles_couts_lignes FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

CREATE TABLE couts_reels (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  mois date NOT NULL CHECK (date_trunc('month', mois) = mois),
  categorie text NOT NULL CHECK (categorie IN ('energie', 'amortissement_materiel', 'liaisons', 'personnel', 'pieces', 'audits')),
  montant bigint NOT NULL CHECK (montant <> 0),
  devise text NOT NULL,
  source text NOT NULL,
  saisi_par text NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT couts_reels_unicite UNIQUE (mois, categorie, source)
);
ALTER TABLE couts_reels ADD CONSTRAINT couts_reels_sans_secret
  CHECK (sans_secret(jsonb_build_array(devise, source, saisi_par)) AND devise ~ '^[A-Z]{3}$'
    AND length(source) BETWEEN 1 AND 200 AND length(saisi_par) BETWEEN 1 AND 200) NOT VALID;
ALTER TABLE couts_reels VALIDATE CONSTRAINT couts_reels_sans_secret;
CREATE TRIGGER couts_reels_creation BEFORE INSERT ON couts_reels FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER couts_reels_immuable BEFORE UPDATE ON couts_reels FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER couts_reels_logique BEFORE DELETE ON couts_reels FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER couts_reels_sans_vidage BEFORE TRUNCATE ON couts_reels FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

GRANT SELECT, INSERT ON modeles_couts, modeles_couts_lignes, couts_reels TO souverain_app;
