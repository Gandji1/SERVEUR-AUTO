-- 0033 — T2-01 / T2-03 : listes ADMINISTRABLES (TDR §9.2 « liste administrable », DNS-18 a « liste administrable »).
-- Les noms réservés et les noms notoires ne sont plus codés en dur : tables en base, amorcées par les listes
-- initiales (contracts/src/etiquette.ts, hameconnage.ts ; un essai compare). Écriture : région d'écriture seulement
-- (CLU-02) ; le droit d'administrer est contrôlé par le domaine (extension.gerer, contracts/droits.yaml).

CREATE TABLE noms_reserves (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  etiquette text NOT NULL CHECK (etiquette ~ '^_?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'),
  -- NULL : réservé dans toutes les extensions ; sinon dans cette extension seulement (« par extension », E-21 §1).
  extension_id uuid REFERENCES extensions (id),
  ajoute_par text NOT NULL,
  motif text NOT NULL,
  ajoute_le timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX noms_reserves_unicite ON noms_reserves (etiquette, coalesce(extension_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE TABLE noms_notoires (
  nom text PRIMARY KEY CHECK (nom ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'),
  categorie text NOT NULL CHECK (categorie IN ('marque', 'domaine_mondial', 'banque', 'administration')),
  ajoute_par text NOT NULL,
  ajoute_le timestamptz NOT NULL DEFAULT now()
);

INSERT INTO noms_reserves (etiquette, extension_id, ajoute_par, motif) VALUES
  ('www', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('admin', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('api', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('ns', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('ns1', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('ns2', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('dns', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('mail', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('smtp', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('root', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('localhost', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('sonde', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('activer', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('support', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('securite', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('souverain', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('acces', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('id', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('compte', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('annuaire', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('portail', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('registre', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('s3', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('ntfy', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('turn', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('wpad', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('autoconfig', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('_acme-challenge', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('test', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('example', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('invalid', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('local', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('onion', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('internal', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('home', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4'),
  ('lan', NULL, 'amorcage:0033', 'TDR §9.2, E-21 §1, charte §4');

INSERT INTO noms_notoires (nom, categorie, ajoute_par) VALUES
  ('google', 'marque', 'amorcage:0033'),
  ('youtube', 'marque', 'amorcage:0033'),
  ('facebook', 'marque', 'amorcage:0033'),
  ('instagram', 'marque', 'amorcage:0033'),
  ('whatsapp', 'marque', 'amorcage:0033'),
  ('twitter', 'marque', 'amorcage:0033'),
  ('linkedin', 'marque', 'amorcage:0033'),
  ('tiktok', 'marque', 'amorcage:0033'),
  ('telegram', 'marque', 'amorcage:0033'),
  ('microsoft', 'marque', 'amorcage:0033'),
  ('outlook', 'marque', 'amorcage:0033'),
  ('apple', 'marque', 'amorcage:0033'),
  ('icloud', 'marque', 'amorcage:0033'),
  ('amazon', 'marque', 'amorcage:0033'),
  ('netflix', 'marque', 'amorcage:0033'),
  ('github', 'marque', 'amorcage:0033'),
  ('yahoo', 'marque', 'amorcage:0033'),
  ('mtn', 'marque', 'amorcage:0033'),
  ('moov', 'marque', 'amorcage:0033'),
  ('orange', 'marque', 'amorcage:0033'),
  ('celtiis', 'marque', 'amorcage:0033'),
  ('paypal', 'banque', 'amorcage:0033'),
  ('visa', 'banque', 'amorcage:0033'),
  ('mastercard', 'banque', 'amorcage:0033'),
  ('westernunion', 'banque', 'amorcage:0033'),
  ('moneygram', 'banque', 'amorcage:0033'),
  ('ecobank', 'banque', 'amorcage:0033'),
  ('gouv', 'administration', 'amorcage:0033'),
  ('impots', 'administration', 'amorcage:0033'),
  ('douane', 'administration', 'amorcage:0033'),
  ('police', 'administration', 'amorcage:0033'),
  ('wikipedia', 'domaine_mondial', 'amorcage:0033'),
  ('wikimedia', 'domaine_mondial', 'amorcage:0033'),
  ('cloudflare', 'domaine_mondial', 'amorcage:0033'),
  ('icann', 'domaine_mondial', 'amorcage:0033'),
  ('iana', 'domaine_mondial', 'amorcage:0033');

CREATE TRIGGER noms_reserves_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON noms_reserves
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();
CREATE TRIGGER noms_notoires_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON noms_notoires
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();

GRANT SELECT, INSERT, DELETE ON noms_reserves, noms_notoires TO souverain_app;
