-- 0067 — T3-04 : la période d'un exercice de restauration est aussi couverte par le contrôle de secret (ADM-12).
-- Contrainte NOT VALID puis VALIDATE (ENG-09) ; 0055 n'est pas modifiée.
ALTER TABLE exercices_restauration ADD CONSTRAINT exercices_restauration_periode_sans_secret
  CHECK (sans_secret(jsonb_build_array(periode))) NOT VALID;
ALTER TABLE exercices_restauration VALIDATE CONSTRAINT exercices_restauration_periode_sans_secret;
