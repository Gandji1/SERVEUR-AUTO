-- 0015 — E-15 §3 (DNS-04, DNS-07) : un CNAME qui vise un nom est DÉSACTIVÉ quand ce nom change d'état ou de
-- détenteur, et son propriétaire est averti (événement). Désactivé : il reste en place (son sous-domaine reste
-- réservé à son propriétaire) mais n'est plus publié dans la zone. Mise à jour progressive (ENG-09) : colonnes
-- facultatives, contraintes ajoutées NOT VALID puis validées.
ALTER TABLE enregistrements_dns ADD COLUMN desactive_le timestamptz;
ALTER TABLE enregistrements_dns ADD COLUMN motif_desactivation text;
ALTER TABLE enregistrements_dns ADD CONSTRAINT enr_motif_desactivation
  CHECK (motif_desactivation IS NULL OR motif_desactivation IN ('CIBLE_ETAT', 'CIBLE_DETENTEUR')) NOT VALID;
ALTER TABLE enregistrements_dns VALIDATE CONSTRAINT enr_motif_desactivation;
ALTER TABLE enregistrements_dns ADD CONSTRAINT enr_desactivation_coherente
  CHECK ((desactive_le IS NULL) = (motif_desactivation IS NULL)) NOT VALID;
ALTER TABLE enregistrements_dns VALIDATE CONSTRAINT enr_desactivation_coherente;
