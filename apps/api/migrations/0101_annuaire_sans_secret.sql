-- 0101 — ADM-12 : les colonnes de texte de annuaire_sites sont couvertes par le contrôle de secret.
-- Contrainte NOT VALID puis VALIDATE (ENG-09) ; 0100 n'est pas modifiée.
ALTER TABLE annuaire_sites ADD CONSTRAINT annuaire_sites_sans_secret
  CHECK (sans_secret(jsonb_build_array(titre, categorie, to_jsonb(mots_cles), consenti_par))) NOT VALID;
ALTER TABLE annuaire_sites VALIDATE CONSTRAINT annuaire_sites_sans_secret;
