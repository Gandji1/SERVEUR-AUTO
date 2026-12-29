-- 0079 — ADM-12 : la colonne de texte de reservations_domaine est couverte par le contrôle de secret.
-- Contrainte NOT VALID puis VALIDATE (ENG-09) ; 0078 n'est pas modifiée.
ALTER TABLE reservations_domaine ADD CONSTRAINT reservations_domaine_sans_secret
  CHECK (sans_secret(to_jsonb(reserve_par))) NOT VALID;
ALTER TABLE reservations_domaine VALIDATE CONSTRAINT reservations_domaine_sans_secret;
