-- 0119 — ADM-12, ENG-09 : les colonnes de texte des tables de 0117 et 0118 sont couvertes par le contrôle de secret.
-- Contraintes NOT VALID puis VALIDATE ; 0117 et 0118 ne sont pas modifiées. `empreinte` des jetons est un octet brut
-- (bytea), non un texte.
ALTER TABLE fenetres_maintenance ADD CONSTRAINT fenetres_maintenance_sans_secret
  CHECK (sans_secret(jsonb_build_array(region, titre, motif, to_jsonb(sites), cree_par, annulee_par, motif_annulation)))
  NOT VALID;
ALTER TABLE fenetres_maintenance VALIDATE CONSTRAINT fenetres_maintenance_sans_secret;

ALTER TABLE jetons_poste ADD CONSTRAINT jetons_poste_sans_secret
  CHECK (sans_secret(jsonb_build_array(nom, to_jsonb(portees), cree_par, revoque_par))) NOT VALID;
ALTER TABLE jetons_poste VALIDATE CONSTRAINT jetons_poste_sans_secret;

ALTER TABLE propositions_poste ADD CONSTRAINT propositions_poste_sans_secret
  CHECK (sans_secret(jsonb_build_array(origine, diagnostic_empreinte))) NOT VALID;
ALTER TABLE propositions_poste VALIDATE CONSTRAINT propositions_poste_sans_secret;

ALTER TABLE paquets_diagnostic ADD CONSTRAINT paquets_diagnostic_sans_secret
  CHECK (sans_secret(jsonb_build_array(empreinte, demandeur))) NOT VALID;
ALTER TABLE paquets_diagnostic VALIDATE CONSTRAINT paquets_diagnostic_sans_secret;
