-- 0043 — DNS-07 (défense en profondeur) : le titulaire d'un nom ne change pas par une écriture directe.
-- Le rôle applicatif a UPDATE sur `noms` : sans ce verrou, `UPDATE noms SET titulaire_id = …` déplaçait un nom sans
-- journal ni génération (donc sans renouveler certificats et accès, E-15). Le trigger n'admet un changement de
-- titulaire_id qu'avec (1) la génération incrémentée de 1, ET (2) soit une attribution initiale (le nom passe d'un
-- état sans titulaire — DISPONIBLE, RESERVE, QUARANTAINE — à un état attribué), soit une ligne `transferts_noms`
-- ACCEPTE ou OFFICE de ce cédant à ce receveur, tranchée dans LA MÊME transaction (tranche_le = now()).
-- Aucune contrainte existante n'est touchée ; ni DROP TRIGGER ni DROP FUNCTION (ENG-09). Fonction non DEFINER :
-- elle ne lit que `transferts_noms`, déjà lisible par le rôle applicatif ; search_path épinglé.

CREATE FUNCTION noms_titulaire_prouve() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  sans_titulaire constant text[] := ARRAY['DISPONIBLE', 'RESERVE', 'QUARANTAINE'];
BEGIN
  IF NEW.generation IS DISTINCT FROM OLD.generation + 1 THEN
    RAISE EXCEPTION 'changement de titulaire du nom % sans génération incrémentée', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'noms_titulaire_prouve';
  END IF;
  IF OLD.etat = ANY (sans_titulaire) AND NOT (NEW.etat = ANY (sans_titulaire)) AND NEW.titulaire_id IS NOT NULL THEN
    RETURN NEW; -- attribution initiale
  END IF;
  IF NEW.titulaire_id IS NOT NULL AND OLD.titulaire_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM transferts_noms t
     WHERE t.nom_id = NEW.id AND t.de_titulaire_id = OLD.titulaire_id AND t.vers_titulaire_id = NEW.titulaire_id
       AND t.etat IN ('ACCEPTE', 'OFFICE') AND t.tranche_le = now()
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'changement de titulaire du nom % sans transfert accepté ou acte d''office correspondant', NEW.id
    USING ERRCODE = 'check_violation', CONSTRAINT = 'noms_titulaire_prouve';
END;
$$;

CREATE TRIGGER noms_titulaire_prouve BEFORE UPDATE OF titulaire_id ON noms
  FOR EACH ROW WHEN (NEW.titulaire_id IS DISTINCT FROM OLD.titulaire_id)
  EXECUTE FUNCTION noms_titulaire_prouve();
