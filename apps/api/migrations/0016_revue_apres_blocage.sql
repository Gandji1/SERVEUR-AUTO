-- 0016 — E-15 §4, décision D37 : un nom bloqué pour abus passe, à la fin du blocage, en REVUE ; seule une
-- décision motivée d'un super-administrateur (« clore_revue ») le rend à la quarantaine. Les contraintes d'état
-- sont élargies au nouvel état (ajoutées NOT VALID puis validées, ENG-09) ; la base refuse une revue close sans
-- motif écrit : ce n'est pas une consigne mais une contrainte.
ALTER TABLE noms DROP CONSTRAINT noms_etat_check;
ALTER TABLE noms ADD CONSTRAINT noms_etat_check CHECK (etat IN ('DISPONIBLE', 'RESERVE', 'ACTIF',
  'EXPIRATION_PROCHE', 'GRACE', 'RETENTION', 'QUARANTAINE', 'SUSPENDU', 'GRACE_SUSPENDUE', 'TRANSFERT_EN_ATTENTE',
  'BLOQUE', 'REVUE')) NOT VALID;
ALTER TABLE noms VALIDATE CONSTRAINT noms_etat_check;

ALTER TABLE journal_noms DROP CONSTRAINT journal_noms_etats;
ALTER TABLE journal_noms ADD CONSTRAINT journal_noms_etats CHECK (
  etat_avant IN ('DISPONIBLE', 'RESERVE', 'ACTIF', 'EXPIRATION_PROCHE', 'GRACE', 'RETENTION', 'QUARANTAINE',
    'SUSPENDU', 'GRACE_SUSPENDUE', 'TRANSFERT_EN_ATTENTE', 'BLOQUE', 'REVUE')
  AND etat_apres IN ('DISPONIBLE', 'RESERVE', 'ACTIF', 'EXPIRATION_PROCHE', 'GRACE', 'RETENTION', 'QUARANTAINE',
    'SUSPENDU', 'GRACE_SUSPENDUE', 'TRANSFERT_EN_ATTENTE', 'BLOQUE', 'REVUE')) NOT VALID;
ALTER TABLE journal_noms VALIDATE CONSTRAINT journal_noms_etats;
ALTER TABLE journal_noms ADD CONSTRAINT journal_noms_revue_motivee
  CHECK (evenement <> 'clore_revue' OR (motif IS NOT NULL AND length(btrim(motif)) >= 10)) NOT VALID;
ALTER TABLE journal_noms VALIDATE CONSTRAINT journal_noms_revue_motivee;

-- Table du socle (0001) : même énumération d'états.
ALTER TABLE domaines DROP CONSTRAINT domaines_etat_check;
ALTER TABLE domaines ADD CONSTRAINT domaines_etat_check CHECK (etat IN ('DISPONIBLE', 'RESERVE', 'ACTIF',
  'EXPIRATION_PROCHE', 'GRACE', 'RETENTION', 'QUARANTAINE', 'SUSPENDU', 'GRACE_SUSPENDUE', 'TRANSFERT_EN_ATTENTE',
  'BLOQUE', 'REVUE')) NOT VALID;
ALTER TABLE domaines VALIDATE CONSTRAINT domaines_etat_check;
