-- 0077 — T3-08 : les colonnes de texte du démarrage à froid et du repli de déverrouillage sont couvertes par le contrôle de
-- secret (ADM-12). Contraintes NOT VALID puis VALIDATE (ENG-09) ; 0076 n'est pas modifiée.
ALTER TABLE demarrage_froid_cycles ADD CONSTRAINT demarrage_froid_cycles_sans_secret
  CHECK (sans_secret(jsonb_build_array(region, coalesce(verdict, '{}'::jsonb)))) NOT VALID;
ALTER TABLE demarrage_froid_cycles VALIDATE CONSTRAINT demarrage_froid_cycles_sans_secret;
ALTER TABLE demarrage_froid_traces ADD CONSTRAINT demarrage_froid_traces_sans_secret
  CHECK (sans_secret(jsonb_build_array(etape, unite, coalesce(classe, ''), resultat))) NOT VALID;
ALTER TABLE demarrage_froid_traces VALIDATE CONSTRAINT demarrage_froid_traces_sans_secret;
ALTER TABLE deverrouillage_repli ADD CONSTRAINT deverrouillage_repli_sans_secret
  CHECK (sans_secret(jsonb_build_array(noeud, auteur))) NOT VALID;
ALTER TABLE deverrouillage_repli VALIDATE CONSTRAINT deverrouillage_repli_sans_secret;
