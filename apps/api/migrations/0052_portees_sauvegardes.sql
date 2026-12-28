-- 0052 — BAK-02, ADM-01 (T3-03) : portées « sauvegardes:restaurer » et « sauvegardes:telecharger » des jetons d'API
-- (une portée par droit de la table : sauvegarde.restaurer, sauvegarde.telecharger). Les verbes admis par le contrôle
-- de 0002 (lire, ecrire, gerer) sont élargis à ces deux-là ; rien d'autre ne change (ENG-09 : contrainte ajoutée
-- NOT VALID puis validée, l'ancienne retirée ensuite ; aucune ligne existante n'est touchée).
ALTER TABLE jetons_api ADD CONSTRAINT jetons_api_portees_verbes CHECK (
  cardinality(portees) BETWEEN 1 AND 32
  AND array_to_string(portees, ',') ~ '^[a-z]+:(lire|ecrire|gerer|restaurer|telecharger)(,[a-z]+:(lire|ecrire|gerer|restaurer|telecharger))*$'
) NOT VALID;
ALTER TABLE jetons_api VALIDATE CONSTRAINT jetons_api_portees_verbes;
ALTER TABLE jetons_api DROP CONSTRAINT jetons_api_portees_check;
