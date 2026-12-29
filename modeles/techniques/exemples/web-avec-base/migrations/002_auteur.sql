-- Étape 2, COMPATIBLE avec l'étape 1 (APP-06) : colonne nullable ajoutée, rien n'est retiré ni renommé ; la version
-- précédente de l'application continue de fonctionner sur ce schéma.
ALTER TABLE publications ADD COLUMN auteur text;
