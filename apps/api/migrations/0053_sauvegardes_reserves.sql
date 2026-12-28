-- 0053 — T3-03, réserves de vérification : (1) la fin de vie d'une sauvegarde (REUSSIE vers EXPIREE) est refusée par la
-- base avant l'échéance de rétention ; (2) une copie physique PostgreSQL enregistre le segment de journal de son départ
-- (lu de backup_label), pour que la restauration à un instant donné exige une chaîne de journaux qui commence là.
-- Compatible avec la version précédente (ENG-09) : colonne facultative, fonction remplacée en place (la 0047 n'est
-- pas modifiée ; ni DROP, ni nouvelle contrainte sur des lignes existantes).
ALTER TABLE elements_sauvegarde ADD COLUMN journal_debut text CHECK (journal_debut IS NULL OR journal_debut ~ '^[0-9A-F]{24}$');

ALTER TABLE elements_sauvegarde ADD CONSTRAINT elements_sauvegarde_journal_debut_sans_secret CHECK (sans_secret(jsonb_build_array(journal_debut))) NOT VALID;
ALTER TABLE elements_sauvegarde VALIDATE CONSTRAINT elements_sauvegarde_journal_debut_sans_secret;

CREATE OR REPLACE FUNCTION sauvegardes_transition() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.sujet IS DISTINCT FROM OLD.sujet OR NEW.application_id IS DISTINCT FROM OLD.application_id
     OR NEW.declencheur IS DISTINCT FROM OLD.declencheur OR NEW.jour IS DISTINCT FROM OLD.jour OR NEW.debut IS DISTINCT FROM OLD.debut
     OR NEW.auteur IS DISTINCT FROM OLD.auteur OR NEW.cree_le IS DISTINCT FROM OLD.cree_le THEN
    RAISE EXCEPTION 'BAK : identité d''une sauvegarde immuable' USING ERRCODE = '42501';
  END IF;
  IF OLD.etat = 'EN_COURS' AND NEW.etat IN ('REUSSIE', 'ECHEC') THEN RETURN NEW; END IF;
  IF OLD.etat = 'REUSSIE' AND NEW.etat = 'EXPIREE' AND NEW.fin IS NOT DISTINCT FROM OLD.fin
     AND NEW.retention_jusqu_a IS NOT DISTINCT FROM OLD.retention_jusqu_a AND NEW.reference IS NOT DISTINCT FROM OLD.reference THEN
    -- BAK-02 : la rétention ne se raccourcit pas ; la date de fin de vie déclarée ne précède jamais l'échéance.
    IF NEW.expiree_le IS NULL OR NEW.expiree_le < OLD.retention_jusqu_a THEN
      RAISE EXCEPTION 'BAK : rétention non échue (%)', OLD.retention_jusqu_a USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'BAK : transition % vers % refusée', OLD.etat, NEW.etat USING ERRCODE = '42501';
END $$;
