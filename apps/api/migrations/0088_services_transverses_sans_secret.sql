-- 0088 — ADM-12 : les colonnes de texte de services_transverses sont couvertes par le contrôle de secret.
-- Contrainte NOT VALID puis VALIDATE (ENG-09) ; 0087 n'est pas modifiée.
ALTER TABLE services_transverses ADD CONSTRAINT services_transverses_sans_secret
  CHECK (sans_secret(jsonb_build_array(code, region, etat, resultat_tests, tests_reference, tests_empreinte,
    tests_couverts, cree_par, active_par, desactive_par, motif_desactivation))) NOT VALID;
ALTER TABLE services_transverses VALIDATE CONSTRAINT services_transverses_sans_secret;
