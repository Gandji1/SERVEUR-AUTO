-- 0066 — T3-10 : aucune valeur secrète dans les journaux de remédiation (ADM-12). Contraintes NOT VALID puis VALIDATE (ENG-09).
ALTER TABLE remediation_pannes ADD CONSTRAINT remediation_pannes_sans_secret
  CHECK (sans_secret(jsonb_build_array(region, domaine, ressource))) NOT VALID;
ALTER TABLE remediation_pannes VALIDATE CONSTRAINT remediation_pannes_sans_secret;
ALTER TABLE remediation_actions ADD CONSTRAINT remediation_actions_sans_secret
  CHECK (sans_secret(jsonb_build_array(ressource, region, domaine, action, acteur, resultat, coalesce(motif, '')))) NOT VALID;
ALTER TABLE remediation_actions VALIDATE CONSTRAINT remediation_actions_sans_secret;
ALTER TABLE remediation_refus ADD CONSTRAINT remediation_refus_sans_secret
  CHECK (sans_secret(jsonb_build_array(ressource, action, acteur, code))) NOT VALID;
ALTER TABLE remediation_refus VALIDATE CONSTRAINT remediation_refus_sans_secret;
ALTER TABLE remediation_disjoncteur ADD CONSTRAINT remediation_disjoncteur_sans_secret
  CHECK (sans_secret(jsonb_build_array(region, coalesce(motif, ''), coalesce(rearme_par, '')))) NOT VALID;
ALTER TABLE remediation_disjoncteur VALIDATE CONSTRAINT remediation_disjoncteur_sans_secret;
