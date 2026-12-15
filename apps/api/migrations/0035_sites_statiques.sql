-- 0035 — service statique mutualisé (T2-13 : APP-03, APP-09, ADR-20). Colonnes et contrainte seulement ; aucune
-- migration commitée n'est modifiée (ENG-09 : contraintes NOT VALID puis VALIDATE, compatibles avec la version
-- précédente de l'application pendant la mise à jour progressive).

-- Une route de site statique vise le service web de Garage (adresse IP littérale, E-14) : la passerelle y présente le
-- nom d'hôte du compartiment du site (« hote_amont »), et pose la CSP stricte des sites statiques (APP-18).
ALTER TABLE routes_passerelle ADD COLUMN hote_amont text;
ALTER TABLE routes_passerelle ADD COLUMN statique boolean NOT NULL DEFAULT false;
ALTER TABLE routes_passerelle ADD CONSTRAINT routes_passerelle_hote_amont_forme
  CHECK (hote_amont IS NULL OR hote_amont ~ '^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$') NOT VALID;
ALTER TABLE routes_passerelle VALIDATE CONSTRAINT routes_passerelle_hote_amont_forme;
ALTER TABLE routes_passerelle ADD CONSTRAINT routes_passerelle_statique_coherente
  CHECK (statique = (hote_amont IS NOT NULL)) NOT VALID;
ALTER TABLE routes_passerelle VALIDATE CONSTRAINT routes_passerelle_statique_coherente;
-- ADM-12 : toute colonne de texte porte le contrôle de secret.
ALTER TABLE routes_passerelle ADD CONSTRAINT routes_passerelle_hote_amont_sans_secret
  CHECK (sans_secret(to_jsonb(hote_amont))) NOT VALID;
ALTER TABLE routes_passerelle VALIDATE CONSTRAINT routes_passerelle_hote_amont_sans_secret;
GRANT UPDATE (hote_amont, statique) ON routes_passerelle TO souverain_app;

-- APP-05 : une version n'est ACTIVE que si sa chaîne est vérifiée. Pour une archive de site statique, il n'y a ni
-- image ni signature de construction : la preuve est l'inventaire des fichiers (sbom_sha256) et le résultat de
-- l'analyse antivirus (analyse_vulnerabilites) ; la clé de signature n'est exigée que pour une image.
ALTER TABLE deploiements DROP CONSTRAINT deploiements_chaine_verifiee;
ALTER TABLE deploiements ADD CONSTRAINT deploiements_chaine_verifiee CHECK (
  etat IN ('PREPARE', 'ECHEC')
  OR (sbom_sha256 IS NOT NULL AND analyse_vulnerabilites IS NOT NULL AND (cle_signature IS NOT NULL OR source ? 'archive'))
) NOT VALID;
ALTER TABLE deploiements VALIDATE CONSTRAINT deploiements_chaine_verifiee;
