-- 0083 — T4-01 (AUT-16, PKI-11, CLI-02, CLI-03, E-01) : configuration SIGNÉE des domaines publics du MOA (amorçage,
-- identité, contenus, contenus de secours, contenus des extensions alignées). Table nouvelle seulement (ENG-09).
-- Une seule ligne : le fichier signé exact (octets que le MOA a signés), sa signature Ed25519 détachée et son empreinte
-- SHA-256, recalculée à l'écriture. Le même fichier est servi tel quel comme « fichier d'amorçage » de repli (CLI-03) :
-- aucun domaine n'est codé en dur, la liste des domaines et leur état (actif, perdu) viennent de ce fichier seul.
-- `serie` ne fait que croître : une configuration plus ancienne (retour en arrière) est refusée par le code et la base.
CREATE TABLE configuration_domaines (
  unique_ligne boolean PRIMARY KEY DEFAULT true CHECK (unique_ligne),
  serie integer NOT NULL CHECK (serie BETWEEN 1 AND 1000000000),
  empreinte text NOT NULL CHECK (empreinte ~ '^[0-9a-f]{64}$'),
  contenu text NOT NULL CHECK (length(contenu) BETWEEN 2 AND 65536),
  signature text NOT NULL CHECK (signature ~ '^[A-Za-z0-9+/]{86}==$'),
  charge_par text NOT NULL CHECK (length(charge_par) BETWEEN 1 AND 200),
  charge_le timestamptz NOT NULL DEFAULT now()
);

-- La série ne recule jamais, même en SQL direct.
CREATE FUNCTION configuration_domaines_serie_croissante() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.serie < OLD.serie THEN
    RAISE EXCEPTION 'T4-01 : la série de la configuration des domaines ne peut pas reculer' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER configuration_domaines_serie BEFORE UPDATE ON configuration_domaines
  FOR EACH ROW EXECUTE FUNCTION configuration_domaines_serie_croissante();

-- CLU-02 : le registre n'est écrit que dans la région d'écriture (fonction de 0012).
CREATE TRIGGER configuration_domaines_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON configuration_domaines
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();

GRANT SELECT, INSERT, UPDATE ON configuration_domaines TO souverain_app;
