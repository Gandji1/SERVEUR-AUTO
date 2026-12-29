-- 0086 — ADM-12 : les colonnes de texte des tables de 0085 sont couvertes par le contrôle de secret.
-- Contrainte NOT VALID puis VALIDATE (ENG-09) ; 0085 n'est pas modifiée.
ALTER TABLE regles_sortie ADD CONSTRAINT regles_sortie_sans_secret
  CHECK (sans_secret(jsonb_build_array(hote, motif, etat, decide_par, motif_decision))) NOT VALID;
ALTER TABLE regles_sortie VALIDATE CONSTRAINT regles_sortie_sans_secret;
ALTER TABLE journal_sortie ADD CONSTRAINT journal_sortie_sans_secret
  CHECK (sans_secret(jsonb_build_array(cle_source, region, hote, methode, decision, motif))) NOT VALID;
ALTER TABLE journal_sortie VALIDATE CONSTRAINT journal_sortie_sans_secret;
