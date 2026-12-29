-- 0096 — numérotation SANS TROU des documents (FIN-02, E-35, JUR-12). Une série par type de document et par région
-- (E-35 : « série de numérotation par région, préfixée ; facturation suspendue si la série n'est pas joignable »).
--
-- Principe : le numéro est attribué par un déclencheur SECURITY DEFINER (propriétaire des tables), DANS la transaction
-- qui insère le document, par une mise à jour de la ligne de la série sous verrou de ligne. Donc :
--  - deux émissions simultanées s'attendent (aucun doublon) ;
--  - un échec, une annulation ou la mort du processus avant la validation défait aussi l'incrément (aucun trou) ;
--  - l'application (souverain_app) n'a AUCUN droit de modifier une série et ne peut pas appeler l'attribution :
--    elle ne peut ni sauter un numéro ni en brûler un ; le propriétaire lui-même ne peut avancer que de un.
-- Interdit : INSERT ... ON CONFLICT DO NOTHING sur un document numéroté (le déclencheur s'exécute avant le conflit et
-- laisserait un trou) ; le code du plan de contrôle l'évite, un test le prouve.

CREATE TABLE series_numerotation (
  code text PRIMARY KEY,
  type text NOT NULL CHECK (type IN ('facture', 'avoir')),
  region text NOT NULL,
  prefixe text NOT NULL,
  largeur smallint NOT NULL CHECK (largeur BETWEEN 4 AND 12),
  dernier bigint NOT NULL DEFAULT 0 CHECK (dernier >= 0),
  cree_par text NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT series_numerotation_unicite UNIQUE (type, region)
);
ALTER TABLE series_numerotation ADD CONSTRAINT series_numerotation_sans_secret
  CHECK (sans_secret(jsonb_build_array(code, region, prefixe, cree_par)) AND code ~ '^[a-z0-9][a-z0-9-]{0,62}$'
    AND region ~ '^[a-z0-9-]{1,63}$' AND prefixe ~ '^[A-Z0-9][A-Z0-9-]{0,23}$' AND length(cree_par) BETWEEN 1 AND 200) NOT VALID;
ALTER TABLE series_numerotation VALIDATE CONSTRAINT series_numerotation_sans_secret;

-- Une série naît à zéro, quoi que l'insertion fournisse.
CREATE FUNCTION facturation_serie_depart() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.dernier := 0;
  NEW.cree_le := now();
  RETURN NEW;
END $$;
CREATE TRIGGER series_numerotation_depart BEFORE INSERT ON series_numerotation FOR EACH ROW EXECUTE FUNCTION facturation_serie_depart();

-- Seule modification admise : dernier + 1.
CREATE FUNCTION facturation_serie_avance() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.dernier <> OLD.dernier + 1
     OR (NEW.code, NEW.type, NEW.region, NEW.prefixe, NEW.largeur, NEW.cree_par, NEW.cree_le)
        IS DISTINCT FROM (OLD.code, OLD.type, OLD.region, OLD.prefixe, OLD.largeur, OLD.cree_par, OLD.cree_le) THEN
    RAISE EXCEPTION 'FIN-02 : une série de numérotation n''avance que de un' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER series_numerotation_avance BEFORE UPDATE ON series_numerotation FOR EACH ROW EXECUTE FUNCTION facturation_serie_avance();
CREATE TRIGGER series_numerotation_logique BEFORE DELETE ON series_numerotation FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER series_numerotation_sans_vidage BEFORE TRUNCATE ON series_numerotation FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

-- Attribution du numéro : déclencheur de factures et d'avoirs (colonnes serie, numero, numero_texte).
CREATE FUNCTION facturation_numeroter() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s public.series_numerotation%ROWTYPE;
  attendu text;
  n bigint;
BEGIN
  attendu := CASE TG_TABLE_NAME WHEN 'factures' THEN 'facture' WHEN 'avoirs' THEN 'avoir' END;
  SELECT * INTO s FROM public.series_numerotation WHERE code = NEW.serie FOR UPDATE;
  IF NOT FOUND OR s.type IS DISTINCT FROM attendu THEN
    RAISE EXCEPTION 'FIN-02 : série de numérotation % inconnue ou d''un autre type', NEW.serie USING ERRCODE = '23503';
  END IF;
  -- INV-08 : chaque région numérote SA série ; une autre région ne l'avance jamais (et sans région inscrite, rien).
  IF s.region IS DISTINCT FROM public.region_locale() THEN
    RAISE EXCEPTION 'FIN-02 : la série % appartient à la région %, région locale %', s.code, s.region,
      coalesce(public.region_locale(), 'non inscrite') USING ERRCODE = 'read_only_sql_transaction';
  END IF;
  UPDATE public.series_numerotation SET dernier = dernier + 1 WHERE code = s.code RETURNING dernier INTO n;
  NEW := jsonb_populate_record(NEW, jsonb_build_object('numero', n, 'numero_texte', s.prefixe || '-' || lpad(n::text, s.largeur, '0')));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION facturation_numeroter() FROM PUBLIC;

GRANT SELECT, INSERT ON series_numerotation TO souverain_app;
