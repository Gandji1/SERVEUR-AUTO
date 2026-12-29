-- 0091 — ADM-12 : les colonnes de texte de actions_hors_connexion sont couvertes par le contrôle de secret.
-- Contrainte NOT VALID puis VALIDATE (ENG-09) ; 0090 n'est pas modifiée.
ALTER TABLE actions_hors_connexion ADD CONSTRAINT actions_hors_connexion_sans_secret
  CHECK (sans_secret(jsonb_build_array(principal, type, cible, empreinte, statut, detail))) NOT VALID;
ALTER TABLE actions_hors_connexion VALIDATE CONSTRAINT actions_hors_connexion_sans_secret;
