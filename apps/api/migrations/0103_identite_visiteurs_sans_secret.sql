-- 0103 — ADM-12 : les colonnes de texte de l'identité des visiteurs sont couvertes par le contrôle de secret.
-- Contraintes NOT VALID puis VALIDATE (ENG-09) ; 0102 n'est pas modifiée.
ALTER TABLE adoptions_identite_visiteurs ADD CONSTRAINT adoptions_identite_visiteurs_sans_secret
  CHECK (sans_secret(jsonb_build_array(client_id, to_jsonb(redirect_uris), etat, adopte_par))) NOT VALID;
ALTER TABLE adoptions_identite_visiteurs VALIDATE CONSTRAINT adoptions_identite_visiteurs_sans_secret;
ALTER TABLE comptes_souverains ADD CONSTRAINT comptes_souverains_sans_secret
  CHECK (sans_secret(jsonb_build_array(sujet_empreinte, sujet_oidc, etat))) NOT VALID;
ALTER TABLE comptes_souverains VALIDATE CONSTRAINT comptes_souverains_sans_secret;
