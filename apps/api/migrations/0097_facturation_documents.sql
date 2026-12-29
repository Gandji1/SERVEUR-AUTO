-- 0097 — relevés d'usage, factures et avoirs (FIN-02, FIN-06). Tables nouvelles seulement (ENG-09).
-- Un relevé clos et sa facture naissent ensemble (une facture par locataire et par mois : UNIQUE) ; une facture émise ne
-- se modifie plus jamais (déclencheurs, y compris pour le propriétaire des tables) : la correction est un AVOIR numéroté
-- (série « avoir »), plafonné par le total de la facture (verrou consultatif par facture, sous concurrence).

CREATE TABLE releves_usage (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  periode_debut timestamptz NOT NULL,
  periode_fin timestamptz NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT releves_usage_unicite UNIQUE (organisation_id, periode_debut),
  CONSTRAINT releves_usage_mois CHECK (
    periode_debut AT TIME ZONE 'UTC' = date_trunc('month', periode_debut AT TIME ZONE 'UTC')
    AND periode_fin AT TIME ZONE 'UTC' = (periode_debut AT TIME ZONE 'UTC') + interval '1 month')
);
CREATE TRIGGER releves_usage_creation BEFORE INSERT ON releves_usage FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER releves_usage_immuable BEFORE UPDATE ON releves_usage FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER releves_usage_logique BEFORE DELETE ON releves_usage FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER releves_usage_sans_vidage BEFORE TRUNCATE ON releves_usage FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

CREATE TABLE releves_usage_lignes (
  releve_id uuid NOT NULL REFERENCES releves_usage (id),
  application text NOT NULL,
  grandeur text NOT NULL CHECK (grandeur IN ('memoire', 'processeur', 'stockage', 'trafic')),
  unite text NOT NULL CHECK (unite IN ('octet', 'millicoeur')),
  echantillons integer NOT NULL CHECK (echantillons >= 1),
  somme bigint NOT NULL CHECK (somme >= 0),
  moyenne bigint NOT NULL CHECK (moyenne >= 0),
  maximum bigint NOT NULL CHECK (maximum >= 0),
  PRIMARY KEY (releve_id, application, grandeur)
);
ALTER TABLE releves_usage_lignes ADD CONSTRAINT releves_usage_lignes_sans_secret
  CHECK (sans_secret(to_jsonb(application)) AND length(application) <= 63) NOT VALID;
ALTER TABLE releves_usage_lignes VALIDATE CONSTRAINT releves_usage_lignes_sans_secret;
CREATE TRIGGER releves_usage_lignes_meme_transaction BEFORE INSERT ON releves_usage_lignes FOR EACH ROW
  EXECUTE FUNCTION facturation_enfant_meme_transaction('releves_usage', 'releve_id');
CREATE TRIGGER releves_usage_lignes_immuable BEFORE UPDATE ON releves_usage_lignes FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER releves_usage_lignes_logique BEFORE DELETE ON releves_usage_lignes FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER releves_usage_lignes_sans_vidage BEFORE TRUNCATE ON releves_usage_lignes FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

-- Taxes : copie des paramètres en vigueur à l'émission, avec la base et le montant de chaque taxe
-- [{ "code", "libelle", "taux_pb", "base", "montant" }] ; mentions : copie aussi (la facture ne dépend plus des paramètres).
CREATE TABLE factures (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  releve_id uuid NOT NULL UNIQUE REFERENCES releves_usage (id),
  serie text NOT NULL REFERENCES series_numerotation (code),
  numero bigint NOT NULL DEFAULT 0,
  numero_texte text NOT NULL DEFAULT '',
  periode_debut timestamptz NOT NULL,
  periode_fin timestamptz NOT NULL,
  devise text NOT NULL,
  decimales smallint NOT NULL CHECK (decimales BETWEEN 0 AND 3),
  parametres_version integer NOT NULL CHECK (parametres_version >= 1),
  taxes jsonb NOT NULL CHECK (jsonb_typeof(taxes) = 'array'),
  mentions jsonb NOT NULL CHECK (jsonb_typeof(mentions) = 'array'),
  total_ht bigint NOT NULL CHECK (total_ht >= 0),
  total_taxes bigint NOT NULL CHECK (total_taxes >= 0),
  total_ttc bigint NOT NULL,
  echeance_le timestamptz NOT NULL,
  emise_par text NOT NULL,
  emise_le timestamptz NOT NULL DEFAULT now(),
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT factures_ttc CHECK (total_ttc = total_ht + total_taxes),
  CONSTRAINT factures_echeance CHECK (echeance_le >= emise_le),
  CONSTRAINT factures_numero_unique UNIQUE (serie, numero),
  CONSTRAINT factures_texte_unique UNIQUE (numero_texte),
  CONSTRAINT factures_identite UNIQUE (id, organisation_id)
);
CREATE INDEX factures_organisation ON factures (organisation_id, emise_le DESC, id DESC);
ALTER TABLE factures ADD CONSTRAINT factures_sans_secret
  CHECK (sans_secret(jsonb_build_array(serie, numero_texte, devise, emise_par)) AND sans_secret(taxes) AND sans_secret(mentions)
    AND length(emise_par) BETWEEN 1 AND 200) NOT VALID;
ALTER TABLE factures VALIDATE CONSTRAINT factures_sans_secret;
-- Le numéro vient du déclencheur de numérotation (jamais du client) ; l'identité et les dates, de l'identité à la création.
-- Les déclencheurs BEFORE s'exécutent dans l'ordre alphabétique de leur nom : d'où les chiffres.
CREATE TRIGGER factures_1_creation BEFORE INSERT ON factures FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le', 'emise_le');
CREATE TRIGGER factures_2_numerotation BEFORE INSERT ON factures FOR EACH ROW EXECUTE FUNCTION facturation_numeroter();
CREATE TRIGGER factures_immuable BEFORE UPDATE ON factures FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER factures_logique BEFORE DELETE ON factures FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER factures_sans_vidage BEFORE TRUNCATE ON factures FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

CREATE TABLE factures_lignes (
  facture_id uuid NOT NULL REFERENCES factures (id),
  rang integer NOT NULL CHECK (rang >= 1),
  application text NOT NULL,
  classe text NOT NULL CHECK (classe IN ('statique', 'bronze', 'argent', 'or')),
  ressource text NOT NULL CHECK (ressource IN ('processeur', 'memoire', 'stockage', 'trafic', 'sauvegardes')),
  plan_version integer NOT NULL CHECK (plan_version >= 1),
  unite text NOT NULL CHECK (unite IN ('coeur_mois', 'gio_mois', 'gio')),
  mesure bigint NOT NULL CHECK (mesure >= 0),
  prix_micro bigint NOT NULL CHECK (prix_micro >= 0),
  montant_ht bigint NOT NULL CHECK (montant_ht >= 0),
  libelle text NOT NULL,
  PRIMARY KEY (facture_id, rang)
);
ALTER TABLE factures_lignes ADD CONSTRAINT factures_lignes_sans_secret
  CHECK (sans_secret(jsonb_build_array(application, libelle)) AND length(application) <= 63 AND length(libelle) BETWEEN 1 AND 300) NOT VALID;
ALTER TABLE factures_lignes VALIDATE CONSTRAINT factures_lignes_sans_secret;
CREATE TRIGGER factures_lignes_meme_transaction BEFORE INSERT ON factures_lignes FOR EACH ROW
  EXECUTE FUNCTION facturation_enfant_meme_transaction('factures', 'facture_id');
CREATE TRIGGER factures_lignes_immuable BEFORE UPDATE ON factures_lignes FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER factures_lignes_logique BEFORE DELETE ON factures_lignes FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER factures_lignes_sans_vidage BEFORE TRUNCATE ON factures_lignes FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

-- Équilibre de la facture, contrôlé à la validation : lignes = total hors taxes, taxes détaillées = total des taxes.
CREATE FUNCTION facturation_facture_equilibree() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  lignes bigint;
  n integer;
  taxes_detail bigint;
BEGIN
  SELECT coalesce(sum(montant_ht), 0), count(*) INTO lignes, n FROM public.factures_lignes WHERE facture_id = NEW.id;
  SELECT coalesce(sum((t ->> 'montant')::bigint), 0) INTO taxes_detail FROM jsonb_array_elements(NEW.taxes) t;
  IF n = 0 OR lignes <> NEW.total_ht OR taxes_detail <> NEW.total_taxes THEN
    RAISE EXCEPTION 'FIN-02 : facture % déséquilibrée (lignes %, total hors taxes %, taxes détaillées %, total des taxes %)',
      NEW.numero_texte, lignes, NEW.total_ht, taxes_detail, NEW.total_taxes USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER factures_equilibre AFTER INSERT ON factures DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION facturation_facture_equilibree();

-- Avoirs : correction d'une facture émise. Même série de numérotation sans trou (type « avoir »).
CREATE TABLE avoirs (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  facture_id uuid NOT NULL,
  organisation_id uuid NOT NULL,
  serie text NOT NULL REFERENCES series_numerotation (code),
  numero bigint NOT NULL DEFAULT 0,
  numero_texte text NOT NULL DEFAULT '',
  motif text NOT NULL,
  taxes jsonb NOT NULL CHECK (jsonb_typeof(taxes) = 'array'),
  total_ht bigint NOT NULL CHECK (total_ht >= 0),
  total_taxes bigint NOT NULL CHECK (total_taxes >= 0),
  total_ttc bigint NOT NULL CHECK (total_ttc > 0),
  emis_par text NOT NULL,
  emis_le timestamptz NOT NULL DEFAULT now(),
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT avoirs_facture FOREIGN KEY (facture_id, organisation_id) REFERENCES factures (id, organisation_id),
  CONSTRAINT avoirs_ttc CHECK (total_ttc = total_ht + total_taxes),
  CONSTRAINT avoirs_numero_unique UNIQUE (serie, numero),
  CONSTRAINT avoirs_texte_unique UNIQUE (numero_texte)
);
CREATE INDEX avoirs_facture ON avoirs (facture_id, emis_le);
ALTER TABLE avoirs ADD CONSTRAINT avoirs_sans_secret
  CHECK (sans_secret(jsonb_build_array(serie, numero_texte, motif, emis_par)) AND sans_secret(taxes)
    AND length(motif) BETWEEN 1 AND 500 AND length(emis_par) BETWEEN 1 AND 200) NOT VALID;
ALTER TABLE avoirs VALIDATE CONSTRAINT avoirs_sans_secret;

-- Plafond : la somme des avoirs d'une facture ne dépasse jamais cette facture (hors taxes et toutes taxes comprises).
-- Le verrou consultatif de la facture sérialise les avoirs et les paiements qui la visent, sous concurrence.
CREATE FUNCTION facturation_avoir_plafonne() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  f public.factures%ROWTYPE;
  deja_ht bigint;
  deja_ttc bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('facture:' || NEW.facture_id::text, 0));
  SELECT * INTO f FROM public.factures WHERE id = NEW.facture_id;
  SELECT coalesce(sum(total_ht), 0), coalesce(sum(total_ttc), 0) INTO deja_ht, deja_ttc FROM public.avoirs WHERE facture_id = NEW.facture_id;
  IF deja_ht + NEW.total_ht > f.total_ht OR deja_ttc + NEW.total_ttc > f.total_ttc THEN
    RAISE EXCEPTION 'FIN-02 : les avoirs dépasseraient la facture % (déjà crédité %, demandé %, facture %)',
      f.numero_texte, deja_ttc, NEW.total_ttc, f.total_ttc USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER avoirs_1_creation BEFORE INSERT ON avoirs FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le', 'emis_le');
CREATE TRIGGER avoirs_2_plafond BEFORE INSERT ON avoirs FOR EACH ROW EXECUTE FUNCTION facturation_avoir_plafonne();
CREATE TRIGGER avoirs_3_numerotation BEFORE INSERT ON avoirs FOR EACH ROW EXECUTE FUNCTION facturation_numeroter();
CREATE TRIGGER avoirs_immuable BEFORE UPDATE ON avoirs FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER avoirs_logique BEFORE DELETE ON avoirs FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER avoirs_sans_vidage BEFORE TRUNCATE ON avoirs FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

CREATE TABLE avoirs_lignes (
  avoir_id uuid NOT NULL REFERENCES avoirs (id),
  rang integer NOT NULL CHECK (rang >= 1),
  libelle text NOT NULL,
  montant_ht bigint NOT NULL CHECK (montant_ht > 0),
  PRIMARY KEY (avoir_id, rang)
);
ALTER TABLE avoirs_lignes ADD CONSTRAINT avoirs_lignes_sans_secret
  CHECK (sans_secret(to_jsonb(libelle)) AND length(libelle) BETWEEN 1 AND 300) NOT VALID;
ALTER TABLE avoirs_lignes VALIDATE CONSTRAINT avoirs_lignes_sans_secret;
CREATE TRIGGER avoirs_lignes_meme_transaction BEFORE INSERT ON avoirs_lignes FOR EACH ROW
  EXECUTE FUNCTION facturation_enfant_meme_transaction('avoirs', 'avoir_id');
CREATE TRIGGER avoirs_lignes_immuable BEFORE UPDATE ON avoirs_lignes FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER avoirs_lignes_logique BEFORE DELETE ON avoirs_lignes FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER avoirs_lignes_sans_vidage BEFORE TRUNCATE ON avoirs_lignes FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

GRANT SELECT, INSERT ON releves_usage, releves_usage_lignes, factures, factures_lignes, avoirs, avoirs_lignes TO souverain_app;
