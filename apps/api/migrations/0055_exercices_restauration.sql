-- 0055 — BAK-06 (T3-04) : exercices de restauration. Une sauvegarde jamais restaurée n'est pas déclarée valide : la
-- validité d'une sauvegarde se lit ici (un exercice RÉUSSI qui la désigne). Table nouvelle seulement (ENG-09). Ajout
-- seul, sauf la fin d'un exercice (EN_COURS vers REUSSI ou ECHEC), imposée par un déclencheur.
CREATE TABLE exercices_restauration (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  -- échantillon hebdomadaire, une application de chaque classe par mois, perte d'un site par semestre.
  type text NOT NULL CHECK (type IN ('echantillon_hebdomadaire', 'classe_mensuelle', 'perte_de_site')),
  -- ISO « 2026-W52 » (semaine), « 2026-12 » (mois), « 2026-S2 » (semestre).
  periode text NOT NULL CHECK (periode ~ '^[0-9]{4}-(W[0-9]{2}|[0-9]{2}|S[12])$'),
  classe text CHECK (classe IS NULL OR classe IN ('statique', 'bronze', 'argent', 'or')),
  -- Sujet restauré (application:<id>, plateforme:…) ou site perdu (site:<nom>).
  sujet text NOT NULL CHECK (sujet ~ '^(application:[0-9a-f-]{36}|plateforme:(supervision|registre-images)|site:[a-z0-9][a-z0-9-]{0,62})$'),
  sauvegarde_id uuid REFERENCES sauvegardes (id),
  etat text NOT NULL DEFAULT 'EN_COURS' CHECK (etat IN ('EN_COURS', 'REUSSI', 'ECHEC')),
  erreur_code text CHECK (erreur_code IS NULL OR erreur_code ~ '^[A-Z][A-Z0-9_]{2,60}$'),
  auteur text NOT NULL CHECK (length(auteur) BETWEEN 1 AND 200),
  debut timestamptz NOT NULL,
  fin timestamptz,
  -- Contrôles réalisés après restauration (un par élément) ; pour la perte d'un site : durée mesurée, référence de la preuve signée.
  resultat jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(resultat) = 'object'),
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT exercices_restauration_fin_ordonnee CHECK (fin IS NULL OR fin >= debut),
  CONSTRAINT exercices_restauration_termine CHECK ((etat = 'EN_COURS') = (fin IS NULL)),
  CONSTRAINT exercices_restauration_echec_motive CHECK ((etat = 'ECHEC') = (erreur_code IS NOT NULL)),
  CONSTRAINT exercices_restauration_classe_mensuelle CHECK ((type = 'classe_mensuelle') = (classe IS NOT NULL)),
  CONSTRAINT exercices_restauration_sauvegarde CHECK (type = 'perte_de_site' OR sauvegarde_id IS NOT NULL),
  CONSTRAINT exercices_restauration_sans_secret CHECK (sans_secret(jsonb_build_array(sujet, auteur, erreur_code, resultat)))
);
-- Un seul exercice non échoué par type, période et sujet (INV-07) : la tâche périodique peut être rejouée.
CREATE UNIQUE INDEX exercices_restauration_un_par_periode ON exercices_restauration (type, periode, sujet) WHERE etat <> 'ECHEC';
CREATE INDEX exercices_restauration_sauvegarde ON exercices_restauration (sauvegarde_id) WHERE etat = 'REUSSI';
CREATE INDEX exercices_restauration_sujet ON exercices_restauration (sujet, debut DESC);

CREATE FUNCTION exercices_restauration_transition() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.type IS DISTINCT FROM OLD.type OR NEW.periode IS DISTINCT FROM OLD.periode
     OR NEW.classe IS DISTINCT FROM OLD.classe OR NEW.sujet IS DISTINCT FROM OLD.sujet
     OR NEW.sauvegarde_id IS DISTINCT FROM OLD.sauvegarde_id OR NEW.auteur IS DISTINCT FROM OLD.auteur
     OR NEW.debut IS DISTINCT FROM OLD.debut OR NEW.cree_le IS DISTINCT FROM OLD.cree_le THEN
    RAISE EXCEPTION 'BAK : identité d''un exercice immuable' USING ERRCODE = '42501';
  END IF;
  IF OLD.etat = 'EN_COURS' AND NEW.etat IN ('REUSSI', 'ECHEC') THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'BAK : transition % vers % refusée', OLD.etat, NEW.etat USING ERRCODE = '42501';
END $$;
CREATE TRIGGER exercices_restauration_transition BEFORE UPDATE ON exercices_restauration FOR EACH ROW EXECUTE FUNCTION exercices_restauration_transition();
CREATE TRIGGER exercices_restauration_logique BEFORE DELETE ON exercices_restauration FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER exercices_restauration_sans_vidage BEFORE TRUNCATE ON exercices_restauration FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

GRANT SELECT, INSERT (type, periode, classe, sujet, sauvegarde_id, auteur, debut) ON exercices_restauration TO souverain_app;
GRANT UPDATE (etat, erreur_code, fin, resultat) ON exercices_restauration TO souverain_app;
