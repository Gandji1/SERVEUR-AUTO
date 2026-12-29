-- 0106 — ADM-12 : les colonnes de texte de images_publiees (0105) sont couvertes par le contrôle de secret.
-- Contrainte NOT VALID puis VALIDATE (ENG-09) ; 0105 n'est pas modifiée.
ALTER TABLE images_publiees ADD CONSTRAINT images_publiees_sans_secret
  CHECK (sans_secret(jsonb_build_array(depot, empreinte, sbom_sha256, resultat_analyse, cle_signature, publie_par))) NOT VALID;
ALTER TABLE images_publiees VALIDATE CONSTRAINT images_publiees_sans_secret;
