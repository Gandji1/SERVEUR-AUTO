-- 0093 — ADM-12 : les colonnes de documents_hors_connexion sont couvertes par le contrôle de secret.
-- Contrainte NOT VALID puis VALIDATE (ENG-09) ; 0092 n'est pas modifiée.
ALTER TABLE documents_hors_connexion ADD CONSTRAINT documents_hors_connexion_sans_secret
  CHECK (sans_secret(jsonb_build_array(cle, valeur))) NOT VALID;
ALTER TABLE documents_hors_connexion VALIDATE CONSTRAINT documents_hors_connexion_sans_secret;
