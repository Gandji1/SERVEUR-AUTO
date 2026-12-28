-- 0071 — T3-07 : les colonnes de texte de la configuration de délestage sont couvertes par le contrôle de secret (ADM-12).
-- Contraintes NOT VALID puis VALIDATE (ENG-09) ; 0070 n'est pas modifiée.
ALTER TABLE delestage_ordre ADD CONSTRAINT delestage_ordre_sans_secret
  CHECK (sans_secret(jsonb_build_array(service, noeud, to_jsonb(depend_de)))) NOT VALID;
ALTER TABLE delestage_ordre VALIDATE CONSTRAINT delestage_ordre_sans_secret;
ALTER TABLE delestage_arrets ADD CONSTRAINT delestage_arrets_sans_secret
  CHECK (sans_secret(jsonb_build_array(service))) NOT VALID;
ALTER TABLE delestage_arrets VALIDATE CONSTRAINT delestage_arrets_sans_secret;
