-- 0084 — ADM-12 : les colonnes de texte de configuration_domaines sont couvertes par le contrôle de secret.
-- Contrainte NOT VALID puis VALIDATE (ENG-09) ; 0083 n'est pas modifiée. Une empreinte, une signature ou un nom de
-- domaine n'est jamais refusé ; une clé privée, un jeton ou une URL à identifiants glissés dans le fichier le sont.
ALTER TABLE configuration_domaines ADD CONSTRAINT configuration_domaines_sans_secret
  CHECK (sans_secret(jsonb_build_array(contenu, signature, empreinte, charge_par))) NOT VALID;
ALTER TABLE configuration_domaines VALIDATE CONSTRAINT configuration_domaines_sans_secret;
