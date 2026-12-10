-- 0014 — ADM-12 : le contrôle de secret couvre aussi la colonne « empreinte » de configuration_extensions
-- (oubliée par 0013, détectée par l'essai automatique « toute colonne de texte … porte le contrôle de secret »).
-- Mise à jour progressive (ENG-09) : contrainte ajoutée NOT VALID, puis validée à part ; l'ancienne est retirée
-- ensuite seulement. Une empreinte hexadécimale n'est jamais refusée.
ALTER TABLE configuration_extensions ADD CONSTRAINT configuration_extensions_sans_secret_complet
  CHECK (sans_secret(jsonb_build_array(charge_par, empreinte))) NOT VALID;
ALTER TABLE configuration_extensions VALIDATE CONSTRAINT configuration_extensions_sans_secret_complet;
ALTER TABLE configuration_extensions DROP CONSTRAINT configuration_extensions_sans_secret;
