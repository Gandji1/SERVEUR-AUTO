-- 0017 — DNS-01, décision D34 : la dernière liste signée chargée est la SEULE autorisation de créer une extension.
-- Elle est conservée avec son empreinte ; la création unitaire (POST /extensions) la consulte. Colonne
-- facultative (une base sans liste chargée n'autorise aucune création), contrainte NOT VALID puis validée (ENG-09).
ALTER TABLE configuration_extensions ADD COLUMN extensions text[];
ALTER TABLE configuration_extensions ADD CONSTRAINT configuration_extensions_liste CHECK (
  extensions IS NOT NULL AND cardinality(extensions) BETWEEN 1 AND 1000
    AND array_position(extensions, NULL) IS NULL
    AND sans_secret(to_jsonb(extensions))) NOT VALID;
-- Une ligne chargée avant 0017 n'a pas de liste : elle est effacée (le prochain chargement signé la recrée), sans
-- quoi la contrainte ne pourrait être validée.
DELETE FROM configuration_extensions WHERE extensions IS NULL;
ALTER TABLE configuration_extensions VALIDATE CONSTRAINT configuration_extensions_liste;
