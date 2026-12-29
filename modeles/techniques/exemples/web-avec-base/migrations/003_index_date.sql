-- Étape 3, COMPATIBLE avec l'étape 2 : un index ne change pas ce que la version précédente lit ou écrit.
CREATE INDEX publications_cree_le ON publications (cree_le);
