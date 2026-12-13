-- 0028 — T2-01 / T2-02 : corrections après la seconde vérification indépendante. Les migrations déjà commitées
-- ne sont pas modifiées ; les contraintes ajoutées le sont NOT VALID puis validées (ENG-09).
--
-- 1. DNS-07 : un transfert garde l'échéance d'ORIGINE du nom. Pendant l'attente, l'échéance du nom est celle de
--    la demande (durée de transfert) ; un refus ou une expiration doit rendre l'échéance d'origine, pas
--    accorder gratuitement une durée « active » neuve.
-- 2. DNS-07 : un transfert tranché porte sa date (tranche_le) — l'expiration (EXPIRE) libère l'index
--    transfert_un_seul_en_cours (0013), qui ne vise que l'état DEMANDE.
-- 3. CLU-02 : la promotion exige une région INSCRITE (grappes_region) et l'isolement CONSTATÉ de l'ancienne
--    région d'écriture (journal_region, ligne « isolee » postérieure à la dernière promotion). Procédure :
--    infra/grappe/registre-region.md.

ALTER TABLE transferts_noms ADD COLUMN echeance_origine timestamptz;

ALTER TABLE transferts_noms
  ADD CONSTRAINT transfert_tranche_date CHECK (etat = 'DEMANDE' OR tranche_le IS NOT NULL) NOT VALID;
ALTER TABLE transferts_noms VALIDATE CONSTRAINT transfert_tranche_date;

-- Constat d'isolement : acte du propriétaire, motivé et journalisé, posé sur la région d'écriture ACTUELLE.
CREATE OR REPLACE FUNCTION constater_isolement_region(motif text) RETURNS void LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  courante text;
BEGIN
  SELECT region_ecriture INTO courante FROM registre_region FOR UPDATE;
  INSERT INTO journal_region (region_avant, region_apres, motif) VALUES (courante, 'isolee', motif);
END;
$$;
REVOKE ALL ON FUNCTION constater_isolement_region(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION promouvoir_region_ecriture(nouvelle text, motif text) RETURNS void LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  avant text;
  derniere_promotion bigint;
BEGIN
  SELECT region_ecriture INTO avant FROM registre_region FOR UPDATE;
  IF nouvelle = 'isolee' OR nouvelle IS NULL THEN
    RAISE EXCEPTION 'région de promotion invalide : %', coalesce(nouvelle, 'NULL') USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF nouvelle = avant THEN
    RAISE EXCEPTION 'la région % est déjà la région d''écriture', nouvelle USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Une région que personne n'a inscrite n'a aucune instance qui puisse écrire : la promouvoir éteindrait
  -- le registre (échec fermé de registre_en_ecriture).
  IF NOT EXISTS (SELECT 1 FROM grappes_region WHERE region = nouvelle) THEN
    RAISE EXCEPTION 'région % non inscrite dans grappes_region : promotion refusée', nouvelle
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- CLU-02 : l'isolement de l'ancienne région précède la promotion (jamais deux autorités simultanées).
  SELECT coalesce(max(id), 0) INTO derniere_promotion FROM journal_region WHERE region_apres <> 'isolee';
  IF NOT EXISTS (
    SELECT 1 FROM journal_region
     WHERE region_avant = avant AND region_apres = 'isolee' AND id > derniere_promotion
  ) THEN
    RAISE EXCEPTION 'isolement de la région % non constaté : promotion refusée (constater_isolement_region)', avant
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE registre_region SET region_ecriture = nouvelle, modifie_le = now();
  INSERT INTO journal_region (region_avant, region_apres, motif) VALUES (avant, nouvelle, motif);
END;
$$;
REVOKE ALL ON FUNCTION promouvoir_region_ecriture(text, text) FROM PUBLIC;
