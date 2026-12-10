-- 0018 — DNS-04, DNS-05 : la machine à états du nom n'est pas qu'une affaire de code applicatif.
-- (1) Le journal des noms est en ajout seul : le rôle applicatif ne peut ni le modifier ni l'effacer.
-- (2) Un changement d'état d'un nom sans transition journalisée dans la MÊME transaction est refusé au COMMIT.
--     Le contrôle ne recopie pas la machine (une seule source : contracts/machines/nom.json) : il exige la trace
--     (état avant, état après) que le code, seul, écrit après avoir appliqué la machine.
REVOKE UPDATE, DELETE ON journal_noms FROM souverain_app;

CREATE FUNCTION noms_transition_journalisee() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.etat IS DISTINCT FROM OLD.etat AND NOT EXISTS (
    SELECT 1 FROM journal_noms j
     WHERE j.nom_id = NEW.id AND j.etat_avant = OLD.etat AND j.etat_apres = NEW.etat AND j.date = now()
  ) THEN
    RAISE EXCEPTION 'changement d''état du nom % de % à % sans transition journalisée', NEW.id, OLD.etat, NEW.etat
      USING ERRCODE = 'check_violation', CONSTRAINT = 'noms_transition_journalisee';
  END IF;
  RETURN NULL;
END;
$$;

-- Différé : le journal est écrit après la mise à jour de l'état, dans la même transaction.
CREATE CONSTRAINT TRIGGER noms_transition_journalisee
  AFTER UPDATE OF etat ON noms
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION noms_transition_journalisee();
