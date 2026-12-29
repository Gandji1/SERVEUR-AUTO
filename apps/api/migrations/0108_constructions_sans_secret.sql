-- 0108 — ADM-12 : les colonnes de texte de constructions (0107) sont couvertes par le contrôle de secret.
-- Contrainte NOT VALID puis VALIDATE (ENG-09) ; 0107 n'est pas modifiée.
ALTER TABLE constructions ADD CONSTRAINT constructions_sans_secret
  CHECK (sans_secret(jsonb_build_array(depot_git, commit_git, fichier_construction, depot, empreinte, construit_par))) NOT VALID;
ALTER TABLE constructions VALIDATE CONSTRAINT constructions_sans_secret;
