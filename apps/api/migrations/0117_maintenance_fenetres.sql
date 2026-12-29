-- 0117 — back-office de maintenance : fenêtres de maintenance planifiées. Une fenêtre a deux effets réels, lus par le
-- registre de la passerelle et par le filtre d'alertes : page de maintenance par site (503 + Retry-After) et
-- suspension des alertes de niveau « alerte » (le niveau « erreur » est toujours envoyé). Une fenêtre ne se modifie
-- pas : elle s'annule (motif obligatoire), jamais supprimée. Contrôle de secret : 0119 (NOT VALID puis VALIDATE).
CREATE TABLE fenetres_maintenance (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  region text NOT NULL DEFAULT region_locale() CHECK (length(region) BETWEEN 1 AND 63),
  titre text NOT NULL CHECK (length(btrim(titre)) BETWEEN 3 AND 200),
  motif text NOT NULL CHECK (length(btrim(motif)) BETWEEN 3 AND 1000),
  debut timestamptz NOT NULL,
  fin timestamptz NOT NULL,
  page_maintenance boolean NOT NULL DEFAULT false,
  suspendre_alertes boolean NOT NULL DEFAULT false,
  -- Noms complets des sites concernés par la page de maintenance ; vide = tous les sites de la région.
  sites text[] NOT NULL DEFAULT '{}' CHECK (cardinality(sites) <= 200),
  cree_par text NOT NULL CHECK (length(btrim(cree_par)) BETWEEN 1 AND 200),
  cree_le timestamptz NOT NULL DEFAULT now(),
  annulee_le timestamptz,
  annulee_par text CHECK (annulee_par IS NULL OR length(btrim(annulee_par)) BETWEEN 1 AND 200),
  motif_annulation text CHECK (motif_annulation IS NULL OR length(btrim(motif_annulation)) BETWEEN 3 AND 1000),
  CONSTRAINT fenetres_maintenance_ordre CHECK (fin > debut),
  CONSTRAINT fenetres_maintenance_duree CHECK (fin <= debut + interval '7 days'),
  CONSTRAINT fenetres_maintenance_effet CHECK (page_maintenance OR suspendre_alertes),
  CONSTRAINT fenetres_maintenance_annulation CHECK (
    (annulee_le IS NULL) = (annulee_par IS NULL) AND (annulee_le IS NULL) = (motif_annulation IS NULL))
);
CREATE INDEX fenetres_maintenance_periode ON fenetres_maintenance (region, debut, fin) WHERE annulee_le IS NULL;

CREATE FUNCTION fenetres_maintenance_garde() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'une fenêtre de maintenance ne se supprime pas : elle s''annule' USING ERRCODE = '42501';
  END IF;
  IF OLD.annulee_le IS NOT NULL THEN
    RAISE EXCEPTION 'fenêtre de maintenance déjà annulée' USING ERRCODE = '23514';
  END IF;
  IF (NEW.id, NEW.region, NEW.titre, NEW.motif, NEW.debut, NEW.fin, NEW.page_maintenance, NEW.suspendre_alertes,
      NEW.sites, NEW.cree_par, NEW.cree_le)
     IS DISTINCT FROM
     (OLD.id, OLD.region, OLD.titre, OLD.motif, OLD.debut, OLD.fin, OLD.page_maintenance, OLD.suspendre_alertes,
      OLD.sites, OLD.cree_par, OLD.cree_le) THEN
    RAISE EXCEPTION 'une fenêtre de maintenance ne se modifie pas : elle s''annule' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER fenetres_maintenance_immuable BEFORE UPDATE OR DELETE ON fenetres_maintenance
  FOR EACH ROW EXECUTE FUNCTION fenetres_maintenance_garde();

GRANT SELECT, INSERT ON fenetres_maintenance TO souverain_app;
GRANT UPDATE (annulee_le, annulee_par, motif_annulation) ON fenetres_maintenance TO souverain_app;
