-- 0054 — BAK-03 (T3-04) : une restauration d'application recrée base, objets, volumes, secrets, configuration et noms.
-- Le catalogue accepte ces natures d'élément en plus des trois premières (ENG-09 : compatible avec la version
-- précédente, qui n'écrit que les trois anciennes ; contrainte ajoutée NOT VALID puis validée, l'ancienne retirée
-- ensuite) ; il accepte aussi les types d'alerte des exercices de restauration (BAK-06).
ALTER TABLE elements_sauvegarde ADD CONSTRAINT elements_sauvegarde_nature_v2
  CHECK (nature IN ('base-logique', 'base-physique', 'archive-dossier', 'volume', 'objets', 'secrets', 'configuration', 'noms')) NOT VALID;
ALTER TABLE elements_sauvegarde VALIDATE CONSTRAINT elements_sauvegarde_nature_v2;
ALTER TABLE elements_sauvegarde DROP CONSTRAINT elements_sauvegarde_nature_check;

ALTER TABLE alertes_sauvegarde ADD CONSTRAINT alertes_sauvegarde_type_v2
  CHECK (type IN ('echec', 'absente', 'journaux_en_retard', 'integrite', 'exercice_manque', 'exercice_echec')) NOT VALID;
ALTER TABLE alertes_sauvegarde VALIDATE CONSTRAINT alertes_sauvegarde_type_v2;
ALTER TABLE alertes_sauvegarde DROP CONSTRAINT alertes_sauvegarde_type_check;
