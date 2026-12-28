-- 0075 — T3-09 (CLU-22, TST-36, INV-04) : reconstruction après perte du quorum du plan de contrôle. L'écriture ne
-- reprend qu'après une vérification d'intégrité réussie ; garanties tenues PAR LA BASE, en plus du code
-- (contracts/src/reconstruction-quorum.ts, machine contracts/machines/reconstruction-quorum.json, source unique du
-- tableau de transitions ci-dessous : tests/integration/reconstruction-quorum.test.ts contrôle leur concordance) :
--  1. une ligne unique d'état ; sans ligne, ou hors de l'état ECRITURE, aucune entrée d'audit métier n'est acceptée
--     (toute écriture du plan de contrôle est auditée, ADM-06 : la transaction entière est annulée) ;
--  2. le retour à ECRITURE après une perte exige un verdict daté ET lié à la tête scellée du journal d'audit ;
--  3. seul le propriétaire de la base (outil de reconstruction) change l'état : le rôle applicatif ne fait que le lire ;
--  4. aucune suppression. Ajout seul : aucun DROP de table, de fonction ou de déclencheur (ENG-09).
CREATE TABLE reconstruction_quorum (
  id smallint PRIMARY KEY CHECK (id = 1),
  etat text NOT NULL DEFAULT 'ECRITURE',
  generation bigint NOT NULL DEFAULT 0,
  verifie_rang bigint,
  verifie_empreinte bytea,
  verifie_le timestamptz,
  maj_le timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE reconstruction_quorum ADD CONSTRAINT reconstruction_quorum_forme CHECK (
  etat IN ('ECRITURE', 'QUORUM_PERDU', 'RECONSTRUCTION', 'LECTURE_SEULE', 'INTEGRITE_REFUSEE')
  AND generation >= 0
  AND (etat <> 'ECRITURE' OR generation = 0 OR (verifie_le IS NOT NULL AND verifie_rang IS NOT NULL AND verifie_empreinte IS NOT NULL))
  AND (verifie_le IS NULL) = (verifie_rang IS NULL) AND (verifie_le IS NULL) = (verifie_empreinte IS NULL)) NOT VALID;
ALTER TABLE reconstruction_quorum VALIDATE CONSTRAINT reconstruction_quorum_forme;
INSERT INTO reconstruction_quorum (id) VALUES (1);
CREATE TRIGGER reconstruction_quorum_logique BEFORE DELETE ON reconstruction_quorum FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER reconstruction_quorum_sans_vidage BEFORE TRUNCATE ON reconstruction_quorum FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- Transition : machine de reconstruction. Verdict d'intégrité (p_rang, p_empreinte) = tête SCELLÉE du journal d'audit
-- au moment du contrôle ; si la tête a changé depuis, le verdict ne vaut plus et la transition est refusée.
CREATE FUNCTION reconstruction_transiter(p_evenement text, p_rang bigint DEFAULT NULL, p_empreinte bytea DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  actuel text; generation_ bigint; neuf text; tete_rang bigint; tete_empreinte bytea;
BEGIN
  SELECT etat, generation INTO actuel, generation_ FROM public.reconstruction_quorum WHERE id = 1 FOR UPDATE;
  IF actuel IS NULL THEN RAISE EXCEPTION 'reconstruction_quorum : état absent' USING ERRCODE = '55000'; END IF;
  neuf := CASE
    WHEN p_evenement = 'perdre_quorum' THEN 'QUORUM_PERDU'
    WHEN p_evenement = 'demarrer_reconstruction' AND actuel IN ('QUORUM_PERDU', 'INTEGRITE_REFUSEE') THEN 'RECONSTRUCTION'
    WHEN p_evenement = 'reconstruction_terminee' AND actuel = 'RECONSTRUCTION' THEN 'LECTURE_SEULE'
    WHEN p_evenement = 'integrite_verifiee' AND actuel = 'LECTURE_SEULE' THEN 'ECRITURE'
    WHEN p_evenement = 'integrite_refusee' AND actuel = 'LECTURE_SEULE' THEN 'INTEGRITE_REFUSEE'
    ELSE NULL END;
  IF neuf IS NULL THEN
    RAISE EXCEPTION 'reconstruction_quorum : « % » interdit depuis %', p_evenement, actuel USING ERRCODE = '55000';
  END IF;
  IF p_evenement = 'integrite_verifiee' THEN
    SELECT coalesce(max(rang), 0) INTO tete_rang FROM public.journal_audit WHERE rang IS NOT NULL;
    SELECT coalesce((SELECT empreinte FROM public.journal_audit WHERE rang = tete_rang), '\x00'::bytea) INTO tete_empreinte;
    IF p_rang IS DISTINCT FROM tete_rang OR p_empreinte IS DISTINCT FROM tete_empreinte THEN
      RAISE EXCEPTION 'reconstruction_quorum : verdict sans lien avec la tête scellée du journal (rang %)', tete_rang USING ERRCODE = '55000';
    END IF;
    UPDATE public.reconstruction_quorum SET etat = neuf, verifie_rang = p_rang, verifie_empreinte = p_empreinte,
      verifie_le = now(), maj_le = now() WHERE id = 1;
  ELSIF p_evenement = 'perdre_quorum' AND actuel <> 'QUORUM_PERDU' THEN
    UPDATE public.reconstruction_quorum SET etat = neuf, generation = generation_ + 1, verifie_rang = NULL,
      verifie_empreinte = NULL, verifie_le = NULL, maj_le = now() WHERE id = 1;
  ELSE
    UPDATE public.reconstruction_quorum SET etat = neuf, maj_le = now() WHERE id = 1;
  END IF;
  RETURN neuf;
END $$;
REVOKE ALL ON FUNCTION reconstruction_transiter(text, bigint, bytea) FROM PUBLIC;

-- Garde d'écriture : hors de l'état ECRITURE, seules les entrées « reconstruction.* » entrent au journal.
CREATE FUNCTION reconstruction_garde_ecriture() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE e text;
BEGIN
  SELECT etat INTO e FROM public.reconstruction_quorum WHERE id = 1;
  IF e IS DISTINCT FROM 'ECRITURE' AND NEW.action !~ '^reconstruction\.' THEN
    RAISE EXCEPTION 'écriture refusée : reconstruction du plan de contrôle en cours ou non vérifiée (état %, CLU-22)', coalesce(e, 'inconnu')
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_audit_reconstruction BEFORE INSERT ON journal_audit
  FOR EACH ROW EXECUTE FUNCTION reconstruction_garde_ecriture();

GRANT SELECT ON reconstruction_quorum TO souverain_app;

-- BAK-08 : la base du plan de contrôle est une donnée de la plateforme, sauvegardée comme les autres (CLU-22).
ALTER TABLE sauvegardes DROP CONSTRAINT sauvegardes_sujet_check;
ALTER TABLE sauvegardes ADD CONSTRAINT sauvegardes_sujet_check
  CHECK (sujet ~ '^(application:[0-9a-f-]{36}|plateforme:(supervision|registre-images|controle))$') NOT VALID;
ALTER TABLE sauvegardes VALIDATE CONSTRAINT sauvegardes_sujet_check;
