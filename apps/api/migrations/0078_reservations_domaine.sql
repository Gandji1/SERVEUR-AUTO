-- 0078 — DNS-04, DNS-06 : POST /domains. Une réservation porte l'organisation qui la demande (contrat : le domaine
-- réservé a un `organisationId` avant d'être attribué). `noms.titulaire_id` ne peut pas la porter : la base refuse tout
-- changement de titulaire hors attribution/transfert prouvé (0043), et il reste posé sur un nom retombé libre. Table
-- nouvelle seulement (ENG-09) ; rien n'est modifié dans `noms`.
-- `echeance` copie l'échéance de la réservation visée : la ligne ne vaut que tant que le nom est RESERVE avec CETTE
-- échéance. Un nom expiré puis réservé par une autre organisation (ou par la création d'une application) porte une autre
-- échéance : l'ancienne ligne ne lui est jamais rattachée.
CREATE TABLE reservations_domaine (
  nom_id uuid PRIMARY KEY REFERENCES noms (id),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  echeance timestamptz NOT NULL,
  reserve_par text NOT NULL CHECK (length(reserve_par) BETWEEN 1 AND 200),
  reserve_le timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reservations_domaine_organisation ON reservations_domaine (organisation_id);

-- CLU-02 : le registre n'est écrit que dans la région d'écriture (fonction de 0012).
CREATE TRIGGER reservations_domaine_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON reservations_domaine
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();

GRANT SELECT, INSERT, UPDATE ON reservations_domaine TO souverain_app;
