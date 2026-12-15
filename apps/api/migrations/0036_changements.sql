-- 0036 — EXP-05, EXP-06, TST-39, ENG-10 : gestion des changements et porte de la pré-production. Tables nouvelles
-- seulement (ENG-09). Le code applique la machine contracts/machines/changement.json (INV-05) ; la base refuse,
-- même à une écriture SQL directe, ce que la règle interdit :
--  1. aucun changement n'entre en production sans une preuve de passage en pré-production LIÉE À SON EMPREINTE
--     (EXP-05 : mini-grappe de trois machines aux mêmes versions que la production, retour arrière mesuré) ;
--  2. aucune approbation par le demandeur ni par une identité qui n'est pas une session humaine (ENG-10 : seule
--     une authentification OIDC du panneau, second facteur compris, produit « oidc:<sujet> ») ; un changement
--     urgent, ou à risque élevé ou critique, exige deux approbateurs distincts (approbation renforcée) ;
--  3. un plan de retour arrière est obligatoire dès l'évaluation ; la fenêtre est bornée ;
--  4. aucun changement non urgent pendant un gel déclaré ; l'urgence est justifiée à la demande et tracée ;
--  5. le journal est en ajout seul, chaîné par empreintes (ADM-06 : même principe que journal_audit), et tout
--     changement d'état, d'approbation, de preuve ou de gel y laisse sa trace dans la MÊME transaction.

CREATE TABLE changements (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  titre text NOT NULL CHECK (length(btrim(titre)) BETWEEN 3 AND 200),
  description text NOT NULL CHECK (length(btrim(description)) BETWEEN 3 AND 4000),
  cible text NOT NULL CHECK (cible IN ('application', 'parametre', 'manifeste', 'infrastructure')),
  -- Empreinte du contenu du changement (manifeste ou paramètre modifié) : la preuve de passage y est liée.
  empreinte text NOT NULL CHECK (empreinte ~ '^sha256:[0-9a-f]{64}$'),
  demandeur text NOT NULL CHECK (length(btrim(demandeur)) BETWEEN 1 AND 200),
  urgent boolean NOT NULL DEFAULT false,
  justification_urgence text,
  risque text CHECK (risque IN ('faible', 'moyen', 'eleve', 'critique')),
  evaluation text,
  plan_retour_arriere text,
  fenetre_debut timestamptz,
  fenetre_fin timestamptz,
  etat text NOT NULL DEFAULT 'DEMANDEE' CHECK (etat IN ('DEMANDEE', 'EVALUEE', 'ESSAI_PREPROD', 'PREPROD_REUSSIE',
    'APPROUVEE', 'EN_PRODUCTION', 'APPLIQUEE', 'RETOURNEE', 'REFUSEE', 'ANNULEE')),
  declenche_par text,
  declenche_le timestamptz,
  cree_le timestamptz NOT NULL DEFAULT now(),
  maj_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT changements_urgence_justifiee CHECK (
    (NOT urgent AND justification_urgence IS NULL)
    OR (urgent AND coalesce(length(btrim(justification_urgence)), 0) >= 20)),
  -- EXP-06 : évaluation du risque, plan de retour arrière (obligatoire) et fenêtre dès que le changement est évalué.
  CONSTRAINT changements_evalue CHECK (
    etat IN ('DEMANDEE', 'REFUSEE', 'ANNULEE')
    OR (risque IS NOT NULL AND coalesce(length(btrim(evaluation)), 0) >= 3
        AND coalesce(length(btrim(plan_retour_arriere)), 0) >= 10
        AND coalesce(fenetre_fin > fenetre_debut, false))),
  CONSTRAINT changements_fenetre_bornee CHECK (fenetre_fin IS NULL OR fenetre_fin <= fenetre_debut + interval '7 days'),
  -- ENG-10 : le déclencheur est une session humaine.
  CONSTRAINT changements_declenche_par_humain CHECK (
    etat NOT IN ('EN_PRODUCTION', 'APPLIQUEE', 'RETOURNEE')
    OR (coalesce(declenche_par ~ '^oidc:[^[:space:]]{1,190}$', false) AND declenche_le IS NOT NULL)),
  CONSTRAINT changements_sans_secret CHECK (sans_secret(jsonb_build_array(titre, description, cible, empreinte,
    demandeur, justification_urgence, evaluation, plan_retour_arriere, declenche_par)))
);
CREATE INDEX changements_etat ON changements (etat);
CREATE TRIGGER changements_creation BEFORE INSERT ON changements FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le', 'maj_le');
CREATE TRIGGER changements_identite BEFORE UPDATE ON changements FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER changements_logique BEFORE DELETE ON changements FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER changements_sans_vidage BEFORE TRUNCATE ON changements FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- EXP-06 : gel déclaré par un super-administrateur humain. Une période de gel ne se modifie ni ne se lève : elle
-- finit à sa date de fin (un changement urgent reste possible, sous approbation renforcée).
CREATE TABLE gels_changements (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  debut timestamptz NOT NULL,
  fin timestamptz NOT NULL,
  motif text NOT NULL CHECK (length(btrim(motif)) BETWEEN 3 AND 500),
  declare_par text NOT NULL CHECK (declare_par ~ '^oidc:[^[:space:]]{1,190}$'),
  declare_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT gels_changements_periode CHECK (fin > debut AND fin <= debut + interval '90 days'),
  CONSTRAINT gels_changements_sans_secret CHECK (sans_secret(jsonb_build_array(motif, declare_par)))
);
CREATE INDEX gels_changements_periode ON gels_changements (debut, fin);
CREATE TRIGGER gels_changements_creation BEFORE INSERT ON gels_changements FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'declare_le');

-- EXP-05 : preuve de passage en pré-production, MESURÉE : états (empreintes d'une lecture normalisée de la grappe)
-- avant, après le changement et après le retour arrière ; le retour arrière doit retrouver l'état initial.
CREATE TABLE preuves_preproduction (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  changement_id uuid NOT NULL REFERENCES changements (id),
  empreinte_changement text NOT NULL CHECK (empreinte_changement ~ '^sha256:[0-9a-f]{64}$'),
  -- ENG-10 : la pré-production est une grappe distincte, nommée « …preprod », jamais la grappe d'essai partagée.
  grappe text NOT NULL CHECK (grappe ~ '^[a-z0-9][a-z0-9-]{0,40}$' AND grappe ~ 'preprod' AND grappe <> 'souverain-grappe-essai'),
  noeuds smallint NOT NULL CHECK (noeuds >= 3),
  noeuds_prets smallint NOT NULL,
  versions_production text NOT NULL CHECK (versions_production ~ '^sha256:[0-9a-f]{64}$'),
  versions_preprod text NOT NULL CHECK (versions_preprod ~ '^sha256:[0-9a-f]{64}$'),
  etat_initial text NOT NULL CHECK (etat_initial ~ '^sha256:[0-9a-f]{64}$'),
  etat_apres_changement text NOT NULL CHECK (etat_apres_changement ~ '^sha256:[0-9a-f]{64}$'),
  etat_apres_retour text NOT NULL CHECK (etat_apres_retour ~ '^sha256:[0-9a-f]{64}$'),
  executee_par text NOT NULL CHECK (length(btrim(executee_par)) BETWEEN 1 AND 200),
  mesuree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT preuves_preproduction_trois_machines_pretes CHECK (noeuds_prets = noeuds),
  CONSTRAINT preuves_preproduction_memes_versions CHECK (versions_preprod = versions_production),
  CONSTRAINT preuves_preproduction_changement_visible CHECK (etat_apres_changement <> etat_initial),
  CONSTRAINT preuves_preproduction_retour_identique CHECK (etat_apres_retour = etat_initial),
  CONSTRAINT preuves_preproduction_sans_secret CHECK (sans_secret(jsonb_build_array(empreinte_changement, grappe,
    versions_production, versions_preprod, etat_initial, etat_apres_changement, etat_apres_retour, executee_par)))
);
CREATE INDEX preuves_preproduction_changement ON preuves_preproduction (changement_id);

-- ENG-10 : approbation humaine. « oidc:<sujet> » est la seule identité issue d'une session du panneau (second
-- facteur WebAuthn des super-administrateurs, E-31) ; « jeton:… », « agent… » ou « systeme:… » ne peuvent pas approuver.
CREATE TABLE approbations_changement (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  changement_id uuid NOT NULL REFERENCES changements (id),
  approuve_par text NOT NULL CHECK (approuve_par ~ '^oidc:[^[:space:]]{1,190}$'),
  role_approbateur text NOT NULL CHECK (role_approbateur = 'super_administrateur'),
  approuvee_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT approbations_changement_sans_secret CHECK (sans_secret(jsonb_build_array(approuve_par, role_approbateur)))
);
CREATE UNIQUE INDEX approbations_changement_une_par_personne ON approbations_changement (changement_id, lower(btrim(approuve_par)));

-- Journal en ajout seul, chaîné (rang consécutif, empreinte = SHA-256(précédente ‖ contenu scellé)). Le rang et
-- les empreintes sont calculés par la base sous verrou consultatif : l'appelant ne les fournit pas.
CREATE TABLE journal_changements (
  rang bigint PRIMARY KEY,
  id uuid NOT NULL DEFAULT uuidv7() UNIQUE CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  changement_id uuid REFERENCES changements (id),
  ressource text NOT NULL CHECK (ressource ~ '^(changement|gel)/[0-9a-f-]{36}$'),
  auteur text NOT NULL CHECK (length(btrim(auteur)) BETWEEN 1 AND 200),
  action text NOT NULL CHECK (action ~ '^[a-z_.]{3,40}$'),
  etat_avant text,
  etat_apres text,
  details jsonb NOT NULL DEFAULT '{}' CHECK (sans_secret(details)),
  date timestamptz NOT NULL DEFAULT now(),
  contenu_scelle text NOT NULL,
  empreinte_precedente bytea NOT NULL,
  empreinte bytea NOT NULL,
  CONSTRAINT journal_changements_sans_secret CHECK (sans_secret(jsonb_build_array(ressource, auteur, action,
    etat_avant, etat_apres, contenu_scelle)))
);
CREATE INDEX journal_changements_changement ON journal_changements (changement_id);

CREATE FUNCTION journal_changements_sceller() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE precedente bytea; dernier bigint; contenu text;
BEGIN
  PERFORM pg_advisory_xact_lock(7260036);
  SELECT rang, empreinte INTO dernier, precedente FROM journal_changements ORDER BY rang DESC LIMIT 1;
  dernier := coalesce(dernier, 0) + 1;
  precedente := coalesce(precedente, '\x00'::bytea);
  contenu := jsonb_build_object('rang', dernier, 'id', NEW.id, 'changement_id', NEW.changement_id,
    'ressource', NEW.ressource, 'auteur', NEW.auteur, 'action', NEW.action, 'etat_avant', NEW.etat_avant,
    'etat_apres', NEW.etat_apres, 'details', NEW.details,
    'date', to_char(NEW.date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text;
  NEW.rang := dernier;
  NEW.contenu_scelle := contenu;
  NEW.empreinte_precedente := precedente;
  NEW.empreinte := sha256(precedente || convert_to(contenu, 'UTF8'));
  RETURN NEW;
END $$;
-- Nom postérieur à journal_changements_creation : la date est déjà forcée quand le contenu est scellé.
CREATE TRIGGER journal_changements_scelle BEFORE INSERT ON journal_changements FOR EACH ROW EXECUTE FUNCTION journal_changements_sceller();
CREATE TRIGGER journal_changements_creation BEFORE INSERT ON journal_changements FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'date');

CREATE FUNCTION journal_changements_ajout_seul() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'EXP-06 : le journal des changements est en ajout seul' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER journal_changements_ajout_seul BEFORE UPDATE OR DELETE ON journal_changements
  FOR EACH ROW EXECUTE FUNCTION journal_changements_ajout_seul();
CREATE TRIGGER journal_changements_sans_vidage BEFORE TRUNCATE ON journal_changements
  FOR EACH STATEMENT EXECUTE FUNCTION journal_changements_ajout_seul();

-- Preuves, approbations et gels ne se modifient ni ne s'effacent.
CREATE TRIGGER preuves_preproduction_ajout_seul BEFORE UPDATE OR DELETE ON preuves_preproduction
  FOR EACH ROW EXECUTE FUNCTION journal_changements_ajout_seul();
CREATE TRIGGER preuves_preproduction_sans_vidage BEFORE TRUNCATE ON preuves_preproduction
  FOR EACH STATEMENT EXECUTE FUNCTION journal_changements_ajout_seul();
CREATE TRIGGER approbations_changement_ajout_seul BEFORE UPDATE OR DELETE ON approbations_changement
  FOR EACH ROW EXECUTE FUNCTION journal_changements_ajout_seul();
CREATE TRIGGER approbations_changement_sans_vidage BEFORE TRUNCATE ON approbations_changement
  FOR EACH STATEMENT EXECUTE FUNCTION journal_changements_ajout_seul();
CREATE TRIGGER gels_changements_ajout_seul BEFORE UPDATE OR DELETE ON gels_changements
  FOR EACH ROW EXECUTE FUNCTION journal_changements_ajout_seul();
CREATE TRIGGER gels_changements_sans_vidage BEFORE TRUNCATE ON gels_changements
  FOR EACH STATEMENT EXECUTE FUNCTION journal_changements_ajout_seul();

-- Nombre d'approbateurs distincts exigé : deux (approbation renforcée) si le changement est urgent ou à risque
-- élevé ou critique, un sinon.
CREATE FUNCTION changements_approbations_requises(urgent boolean, risque text) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN urgent OR risque IN ('eleve', 'critique') THEN 2 ELSE 1 END
$$;

-- Approbation : seulement après le passage en pré-production, jamais par le demandeur (même casse et espaces mis
-- à part) — E-32 §3, ENG-10.
CREATE FUNCTION approbations_changement_garde() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE c changements%ROWTYPE;
BEGIN
  SELECT * INTO c FROM changements WHERE id = NEW.changement_id FOR SHARE;
  IF NOT FOUND OR c.etat <> 'PREPROD_REUSSIE' THEN
    RAISE EXCEPTION 'EXP-06 : approbation d''un changement qui n''est pas passé en pré-production' USING ERRCODE = 'check_violation';
  END IF;
  IF lower(btrim(NEW.approuve_par)) = lower(btrim(c.demandeur)) THEN
    RAISE EXCEPTION 'ENG-10 : le demandeur ne peut pas approuver son propre changement' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'approbations_changement_distincte';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approbations_changement_garde BEFORE INSERT ON approbations_changement
  FOR EACH ROW EXECUTE FUNCTION approbations_changement_garde();

-- Preuve : seulement pendant l'essai, et pour l'empreinte exacte du changement.
CREATE FUNCTION preuves_preproduction_garde() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE c changements%ROWTYPE;
BEGIN
  SELECT * INTO c FROM changements WHERE id = NEW.changement_id FOR SHARE;
  IF NOT FOUND OR c.etat <> 'ESSAI_PREPROD' THEN
    RAISE EXCEPTION 'EXP-05 : preuve de passage hors d''un essai de pré-production ouvert' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.empreinte_changement <> c.empreinte THEN
    RAISE EXCEPTION 'EXP-05 : la preuve porte sur un autre contenu que celui du changement' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'preuves_preproduction_empreinte';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER preuves_preproduction_garde BEFORE INSERT ON preuves_preproduction
  FOR EACH ROW EXECUTE FUNCTION preuves_preproduction_garde();

-- Gardes de l'état d'un changement (la machine reste la seule table de transitions ; ici, seulement ce qui
-- protège la production et la demande).
CREATE FUNCTION changements_garde() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n integer;
BEGIN
  IF (NEW.titre, NEW.description, NEW.cible, NEW.empreinte, NEW.demandeur, NEW.urgent, NEW.justification_urgence)
     IS DISTINCT FROM (OLD.titre, OLD.description, OLD.cible, OLD.empreinte, OLD.demandeur, OLD.urgent, OLD.justification_urgence) THEN
    RAISE EXCEPTION 'EXP-06 : la demande est immuable' USING ERRCODE = '42501';
  END IF;
  IF OLD.etat <> 'DEMANDEE' AND (NEW.risque, NEW.evaluation, NEW.plan_retour_arriere, NEW.fenetre_debut, NEW.fenetre_fin)
     IS DISTINCT FROM (OLD.risque, OLD.evaluation, OLD.plan_retour_arriere, OLD.fenetre_debut, OLD.fenetre_fin) THEN
    RAISE EXCEPTION 'EXP-06 : l''évaluation est figée une fois posée' USING ERRCODE = '42501';
  END IF;
  IF OLD.declenche_par IS NOT NULL AND (NEW.declenche_par, NEW.declenche_le) IS DISTINCT FROM (OLD.declenche_par, OLD.declenche_le) THEN
    RAISE EXCEPTION 'EXP-06 : le déclenchement est définitif' USING ERRCODE = '42501';
  END IF;
  IF OLD.etat IN ('APPLIQUEE', 'RETOURNEE', 'REFUSEE', 'ANNULEE') AND NEW.etat IS DISTINCT FROM OLD.etat THEN
    RAISE EXCEPTION 'EXP-06 : état terminal (%)', OLD.etat USING ERRCODE = 'check_violation';
  END IF;
  NEW.maj_le := now();
  IF NEW.etat IS NOT DISTINCT FROM OLD.etat THEN RETURN NEW; END IF;

  IF NEW.etat = 'EVALUEE' AND OLD.etat = 'DEMANDEE' AND NOT NEW.urgent AND EXISTS (
       SELECT 1 FROM gels_changements g WHERE g.debut < NEW.fenetre_fin AND g.fin > NEW.fenetre_debut) THEN
    RAISE EXCEPTION 'EXP-06 : fenêtre dans une période de gel : changement non urgent refusé' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'changements_gel';
  END IF;
  IF NEW.etat = 'PREPROD_REUSSIE' AND NOT EXISTS (
       SELECT 1 FROM preuves_preproduction p WHERE p.changement_id = NEW.id AND p.empreinte_changement = NEW.empreinte) THEN
    RAISE EXCEPTION 'EXP-05 : aucune preuve de passage en pré-production pour l''empreinte de ce changement'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'changements_preuve';
  END IF;
  IF NEW.etat IN ('APPROUVEE', 'EN_PRODUCTION') THEN
    SELECT count(DISTINCT lower(btrim(a.approuve_par))) INTO n FROM approbations_changement a
     WHERE a.changement_id = NEW.id AND lower(btrim(a.approuve_par)) <> lower(btrim(NEW.demandeur));
    IF n < changements_approbations_requises(NEW.urgent, NEW.risque) THEN
      RAISE EXCEPTION 'ENG-10 : approbation humaine insuffisante (% sur %)', n,
        changements_approbations_requises(NEW.urgent, NEW.risque) USING ERRCODE = 'check_violation',
        CONSTRAINT = 'changements_approbation';
    END IF;
  END IF;
  IF NEW.etat = 'EN_PRODUCTION' THEN
    IF OLD.etat <> 'APPROUVEE' THEN
      RAISE EXCEPTION 'EXP-05 : la production n''est atteinte que depuis un changement approuvé' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM preuves_preproduction p WHERE p.changement_id = NEW.id AND p.empreinte_changement = NEW.empreinte) THEN
      RAISE EXCEPTION 'EXP-05 : production refusée sans preuve de passage en pré-production pour cette empreinte'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'changements_preuve';
    END IF;
    IF now() NOT BETWEEN NEW.fenetre_debut AND NEW.fenetre_fin THEN
      RAISE EXCEPTION 'EXP-06 : hors de la fenêtre du changement' USING ERRCODE = 'check_violation', CONSTRAINT = 'changements_fenetre';
    END IF;
    IF NOT NEW.urgent AND EXISTS (SELECT 1 FROM gels_changements g WHERE g.debut <= now() AND now() < g.fin) THEN
      RAISE EXCEPTION 'EXP-06 : période de gel : changement non urgent refusé' USING ERRCODE = 'check_violation',
        CONSTRAINT = 'changements_gel';
    END IF;
  END IF;
  IF NEW.etat IN ('APPLIQUEE', 'RETOURNEE') AND OLD.etat <> 'EN_PRODUCTION' THEN
    RAISE EXCEPTION 'EXP-06 : issue de production sans déclenchement' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER changements_garde BEFORE UPDATE ON changements FOR EACH ROW EXECUTE FUNCTION changements_garde();

-- Tout fait laisse sa trace au journal dans la MÊME transaction (contrôle différé à la validation, comme 0018).
CREATE FUNCTION changements_etat_journalise() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM journal_changements j WHERE j.changement_id = NEW.id AND j.etat_avant IS NULL
                    AND j.etat_apres = NEW.etat AND j.date = now()) THEN
      RAISE EXCEPTION 'EXP-06 : changement % créé sans trace au journal', NEW.id USING ERRCODE = 'check_violation',
        CONSTRAINT = 'changements_journalise';
    END IF;
  ELSIF NEW.etat IS DISTINCT FROM OLD.etat AND NOT EXISTS (
      SELECT 1 FROM journal_changements j WHERE j.changement_id = NEW.id AND j.etat_avant = OLD.etat
         AND j.etat_apres = NEW.etat AND j.date = now()) THEN
    RAISE EXCEPTION 'EXP-06 : changement d''état de % de % à % sans trace au journal', NEW.id, OLD.etat, NEW.etat
      USING ERRCODE = 'check_violation', CONSTRAINT = 'changements_journalise';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER changements_etat_journalise AFTER INSERT OR UPDATE OF etat ON changements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION changements_etat_journalise();

CREATE FUNCTION changements_fait_journalise() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE ok boolean;
BEGIN
  IF TG_TABLE_NAME = 'approbations_changement' THEN
    SELECT EXISTS (SELECT 1 FROM journal_changements j WHERE j.changement_id = NEW.changement_id
       AND j.action = 'approbation' AND j.details->>'approuve_par' = NEW.approuve_par AND j.date = now()) INTO ok;
  ELSIF TG_TABLE_NAME = 'preuves_preproduction' THEN
    SELECT EXISTS (SELECT 1 FROM journal_changements j WHERE j.changement_id = NEW.changement_id
       AND j.action = 'preuve_preproduction' AND j.details->>'preuve' = NEW.id::text AND j.date = now()) INTO ok;
  ELSE
    SELECT EXISTS (SELECT 1 FROM journal_changements j WHERE j.ressource = 'gel/' || NEW.id
       AND j.action = 'gel_declare' AND j.date = now()) INTO ok;
  END IF;
  IF NOT ok THEN
    RAISE EXCEPTION 'EXP-06 : % % sans trace au journal', TG_TABLE_NAME, NEW.id USING ERRCODE = 'check_violation',
      CONSTRAINT = 'changements_journalise';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER approbations_changement_journalisee AFTER INSERT ON approbations_changement
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION changements_fait_journalise();
CREATE CONSTRAINT TRIGGER preuves_preproduction_journalisee AFTER INSERT ON preuves_preproduction
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION changements_fait_journalise();
CREATE CONSTRAINT TRIGGER gels_changements_journalise AFTER INSERT ON gels_changements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION changements_fait_journalise();

-- Droits du rôle applicatif : jamais de suppression ; la demande n'est insérée qu'avec ses colonnes de demande ;
-- l'état et l'évaluation seuls se mettent à jour ; le journal, les preuves, approbations et gels : ajout seul.
GRANT SELECT ON changements, gels_changements, preuves_preproduction, approbations_changement, journal_changements TO souverain_app;
GRANT INSERT (titre, description, cible, empreinte, demandeur, urgent, justification_urgence) ON changements TO souverain_app;
GRANT UPDATE (risque, evaluation, plan_retour_arriere, fenetre_debut, fenetre_fin, etat, declenche_par, declenche_le)
  ON changements TO souverain_app;
GRANT INSERT (debut, fin, motif, declare_par) ON gels_changements TO souverain_app;
GRANT INSERT (changement_id, empreinte_changement, grappe, noeuds, noeuds_prets, versions_production, versions_preprod,
  etat_initial, etat_apres_changement, etat_apres_retour, executee_par) ON preuves_preproduction TO souverain_app;
GRANT INSERT (changement_id, approuve_par, role_approbateur) ON approbations_changement TO souverain_app;
GRANT INSERT (changement_id, ressource, auteur, action, etat_avant, etat_apres, details) ON journal_changements TO souverain_app;
