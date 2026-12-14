-- ADM-12 / ADM-13 : défense en profondeur sur les tables et fonctions ajoutées par 0027 à 0033 (ENG-09 : contraintes
-- NOT VALID puis VALIDATE ; aucune migration commitée n'est modifiée).
-- ADM-12 : toute colonne de texte porte le contrôle de secret.
ALTER TABLE deploiements ADD CONSTRAINT deploiements_sans_secret_texte
  CHECK (sans_secret(jsonb_build_array(empreinte_image, sauvegarde_id, migration_jouee))) NOT VALID;
ALTER TABLE deploiements VALIDATE CONSTRAINT deploiements_sans_secret_texte;
ALTER TABLE approbations_derogation ADD CONSTRAINT approbations_derogation_sans_secret_texte
  CHECK (sans_secret(to_jsonb(role_approbateur))) NOT VALID;
ALTER TABLE approbations_derogation VALIDATE CONSTRAINT approbations_derogation_sans_secret_texte;
ALTER TABLE usage_application ADD CONSTRAINT usage_application_sans_secret_texte
  CHECK (sans_secret(to_jsonb(application))) NOT VALID;
ALTER TABLE usage_application VALIDATE CONSTRAINT usage_application_sans_secret_texte;
ALTER TABLE reservations_stockage ADD CONSTRAINT reservations_stockage_sans_secret_texte
  CHECK (sans_secret(jsonb_build_array(application, cle))) NOT VALID;
ALTER TABLE reservations_stockage VALIDATE CONSTRAINT reservations_stockage_sans_secret_texte;
ALTER TABLE noms_reserves ADD CONSTRAINT noms_reserves_sans_secret_texte
  CHECK (sans_secret(jsonb_build_array(etiquette, ajoute_par, motif))) NOT VALID;
ALTER TABLE noms_reserves VALIDATE CONSTRAINT noms_reserves_sans_secret_texte;
ALTER TABLE noms_notoires ADD CONSTRAINT noms_notoires_sans_secret_texte
  CHECK (sans_secret(jsonb_build_array(nom, ajoute_par))) NOT VALID;
ALTER TABLE noms_notoires VALIDATE CONSTRAINT noms_notoires_sans_secret_texte;

-- ADM-13 : chaque fonction épingle son search_path, pg_temp en dernier.
ALTER FUNCTION amont_autorise(text) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION derogations_waf_revocation_definitive() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION derogations_waf_adossee() SET search_path = pg_catalog, public, pg_temp;
