-- 0076 — T3-08 : démarrage à froid après coupure totale (AUT-04, AUT-05, AUT-07, CLU-20 ; erratum E-04, E-05, E-06).
-- Tables nouvelles seulement (ENG-09). Rien ici ne supprime de donnée : un cycle et sa trace sont en ajout, jamais effacés.
-- Aucune phrase de passe, aucune part de Shamir, aucune clé n'est jamais écrite en base : seul l'USAGE du repli est consigné.

-- Un cycle de démarrage à froid. `debut` est le chronomètre d'AUT-07 (E-06 pt 3) : l'instant où l'énergie passe au-dessus du
-- seuil d'INF-10 ; il reste NULL tant que l'énergie n'a pas atteint ce seuil (rien de non prioritaire ne démarre avant).
CREATE TABLE demarrage_froid_cycles (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  region text NOT NULL CHECK (region ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  ouvert_le timestamptz NOT NULL DEFAULT now(),
  debut timestamptz,
  fin timestamptz,
  etat text NOT NULL DEFAULT 'EN_COURS' CHECK (etat IN ('EN_COURS', 'TERMINE', 'ECHEC')),
  -- Verdict d'AUT-07 (cibles par classe) : posé à la clôture.
  verdict jsonb CHECK (verdict IS NULL OR jsonb_typeof(verdict) = 'object'),
  CONSTRAINT demarrage_froid_fin_coherente CHECK ((etat = 'EN_COURS') = (fin IS NULL AND verdict IS NULL))
);
-- Un seul cycle ouvert par région : un second démarrage ne peut pas doubler le premier.
CREATE UNIQUE INDEX demarrage_froid_un_ouvert ON demarrage_froid_cycles (region) WHERE etat = 'EN_COURS';

-- Trace horodatée par étape du graphe (E-06 : « par application et par étape ») et par mise sous tension (AUT-06).
-- `unite` : '' pour l'étape elle-même, l'identifiant de l'application pour une classe, le nœud pour `alimenter`.
CREATE TABLE demarrage_froid_traces (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  cycle uuid NOT NULL REFERENCES demarrage_froid_cycles (id),
  etape text NOT NULL CHECK (etape ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  unite text NOT NULL DEFAULT '' CHECK (unite ~ '^([a-z0-9][a-z0-9._:-]{0,126})?$'),
  classe text CHECK (classe IS NULL OR classe IN ('statique', 'bronze', 'argent', 'or')),
  demarre_le timestamptz,
  en_service_le timestamptz,
  tentatives smallint NOT NULL DEFAULT 0 CHECK (tentatives BETWEEN 0 AND 3),
  resultat text NOT NULL CHECK (resultat IN ('en_cours', 'en_service', 'echec', 'bloque', 'alimente')),
  CONSTRAINT demarrage_froid_traces_unique UNIQUE (cycle, etape, unite),
  CONSTRAINT demarrage_froid_traces_service_apres CHECK (en_service_le IS NULL OR demarre_le IS NULL OR en_service_le >= demarre_le)
);
CREATE INDEX demarrage_froid_traces_cycle ON demarrage_froid_traces (cycle, demarre_le);

-- AUT-05 / E-04 pt 5 : usage du repli de Shamir. La phrase de passe est renouvelée après chaque usage : tant que
-- `renouvele_le` est NULL, le repli est « à renouveler » (alerte). Aucune part, aucune phrase de passe ici.
CREATE TABLE deverrouillage_repli (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  noeud text NOT NULL CHECK (noeud ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  auteur text NOT NULL CHECK (length(auteur) BETWEEN 1 AND 200),
  parts_presentees smallint NOT NULL CHECK (parts_presentees BETWEEN 3 AND 5),
  utilise_le timestamptz NOT NULL DEFAULT now(),
  renouvele_le timestamptz,
  CONSTRAINT deverrouillage_repli_renouvele_apres CHECK (renouvele_le IS NULL OR renouvele_le >= utilise_le)
);
CREATE INDEX deverrouillage_repli_a_renouveler ON deverrouillage_repli (noeud) WHERE renouvele_le IS NULL;

CREATE FUNCTION demarrage_froid_cycle_transition() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.region IS DISTINCT FROM OLD.region OR NEW.ouvert_le IS DISTINCT FROM OLD.ouvert_le THEN
    RAISE EXCEPTION 'AUT-07 : un cycle de démarrage est immuable (région, ouverture)' USING ERRCODE = '42501';
  END IF;
  -- Le chronomètre ne se pose qu'une fois et ne recule jamais (E-06 pt 3).
  IF OLD.debut IS NOT NULL AND NEW.debut IS DISTINCT FROM OLD.debut THEN
    RAISE EXCEPTION 'AUT-07 : le chronomètre du démarrage à froid ne se modifie pas' USING ERRCODE = '42501';
  END IF;
  IF OLD.etat <> 'EN_COURS' THEN
    RAISE EXCEPTION 'AUT-07 : un cycle clos ne se rouvre pas' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER demarrage_froid_cycle_transition BEFORE UPDATE ON demarrage_froid_cycles FOR EACH ROW EXECUTE FUNCTION demarrage_froid_cycle_transition();

CREATE FUNCTION demarrage_froid_trace_transition() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.cycle IS DISTINCT FROM OLD.cycle OR NEW.etape IS DISTINCT FROM OLD.etape
     OR NEW.unite IS DISTINCT FROM OLD.unite OR NEW.classe IS DISTINCT FROM OLD.classe
     OR (OLD.demarre_le IS NOT NULL AND NEW.demarre_le IS DISTINCT FROM OLD.demarre_le) THEN
    RAISE EXCEPTION 'AUT-07 : une trace de démarrage est immuable (identité, première mise en route)' USING ERRCODE = '42501';
  END IF;
  IF OLD.en_service_le IS NOT NULL AND NEW.en_service_le IS DISTINCT FROM OLD.en_service_le THEN
    RAISE EXCEPTION 'AUT-07 : l''instant de mise en service ne se réécrit pas' USING ERRCODE = '42501';
  END IF;
  IF NEW.tentatives < OLD.tentatives THEN
    RAISE EXCEPTION 'AUT-09 : le compte de tentatives ne décroît pas' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER demarrage_froid_trace_transition BEFORE UPDATE ON demarrage_froid_traces FOR EACH ROW EXECUTE FUNCTION demarrage_froid_trace_transition();

CREATE FUNCTION deverrouillage_repli_transition() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.noeud IS DISTINCT FROM OLD.noeud OR NEW.auteur IS DISTINCT FROM OLD.auteur
     OR NEW.parts_presentees IS DISTINCT FROM OLD.parts_presentees OR NEW.utilise_le IS DISTINCT FROM OLD.utilise_le THEN
    RAISE EXCEPTION 'SEC-14 : l''usage du repli est immuable' USING ERRCODE = '42501';
  END IF;
  IF OLD.renouvele_le IS NOT NULL THEN
    RAISE EXCEPTION 'AUT-05 : un renouvellement ne se réécrit pas' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deverrouillage_repli_transition BEFORE UPDATE ON deverrouillage_repli FOR EACH ROW EXECUTE FUNCTION deverrouillage_repli_transition();

CREATE TRIGGER demarrage_froid_cycles_logique BEFORE DELETE ON demarrage_froid_cycles FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER demarrage_froid_cycles_sans_vidage BEFORE TRUNCATE ON demarrage_froid_cycles FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER demarrage_froid_traces_logique BEFORE DELETE ON demarrage_froid_traces FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER demarrage_froid_traces_sans_vidage BEFORE TRUNCATE ON demarrage_froid_traces FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER deverrouillage_repli_logique BEFORE DELETE ON deverrouillage_repli FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER deverrouillage_repli_sans_vidage BEFORE TRUNCATE ON deverrouillage_repli FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

GRANT SELECT, INSERT (region, ouvert_le, debut) ON demarrage_froid_cycles TO souverain_app;
GRANT UPDATE (debut, fin, etat, verdict) ON demarrage_froid_cycles TO souverain_app;
GRANT SELECT, INSERT (cycle, etape, unite, classe, demarre_le, en_service_le, tentatives, resultat) ON demarrage_froid_traces TO souverain_app;
GRANT UPDATE (demarre_le, en_service_le, tentatives, resultat) ON demarrage_froid_traces TO souverain_app;
GRANT SELECT, INSERT (noeud, auteur, parts_presentees) ON deverrouillage_repli TO souverain_app;
GRANT UPDATE (renouvele_le) ON deverrouillage_repli TO souverain_app;
