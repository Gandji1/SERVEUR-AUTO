-- 0082 — ADM-12 : les colonnes de texte du registre des dépôts d'archive (0081) sont couvertes par le contrôle de secret.
-- Contraintes NOT VALID puis VALIDATE (ENG-09) ; 0081 n'est pas modifiée.
ALTER TABLE depots_archive_site ADD CONSTRAINT depots_archive_site_sans_secret
  CHECK (sans_secret(jsonb_build_array(sha256, coalesce(inventaire, '{}'::jsonb)))) NOT VALID;
ALTER TABLE depots_archive_site VALIDATE CONSTRAINT depots_archive_site_sans_secret;
