-- 0113 — ADM-12, ENG-09 : les colonnes de texte des tables du pont de courriel sont couvertes par le contrôle de
-- secret. Contraintes NOT VALID puis VALIDATE ; 0110 à 0112 ne sont pas modifiées. La colonne `message` (octets d'un
-- courriel à envoyer) n'est pas un texte de la plateforme : elle est effacée dès l'envoi (0111).
ALTER TABLE pont_courriel_organisations ADD CONSTRAINT pont_courriel_organisations_sans_secret
  CHECK (sans_secret(jsonb_build_array(motif, decide_par))) NOT VALID;
ALTER TABLE pont_courriel_organisations VALIDATE CONSTRAINT pont_courriel_organisations_sans_secret;

ALTER TABLE pont_alias ADD CONSTRAINT pont_alias_sans_secret
  CHECK (sans_secret(jsonb_build_array(boite_interne, alias_local, cree_par))) NOT VALID;
ALTER TABLE pont_alias VALIDATE CONSTRAINT pont_alias_sans_secret;

ALTER TABLE pont_courriel_arrets ADD CONSTRAINT pont_courriel_arrets_sans_secret
  CHECK (sans_secret(jsonb_build_array(region, motif, decide_par, leve_par))) NOT VALID;
ALTER TABLE pont_courriel_arrets VALIDATE CONSTRAINT pont_courriel_arrets_sans_secret;

ALTER TABLE pont_sortants ADD CONSTRAINT pont_sortants_sans_secret
  CHECK (sans_secret(jsonb_build_array(region, cle_idempotence, message_id, expediteur, destinataires, etat,
    dernier_motif))) NOT VALID;
ALTER TABLE pont_sortants VALIDATE CONSTRAINT pont_sortants_sans_secret;

ALTER TABLE pont_courriel_journal ADD CONSTRAINT pont_courriel_journal_sans_secret
  CHECK (sans_secret(jsonb_build_array(region, direction, decision, motif, alias_local, message_id, domaines))) NOT VALID;
ALTER TABLE pont_courriel_journal VALIDATE CONSTRAINT pont_courriel_journal_sans_secret;
