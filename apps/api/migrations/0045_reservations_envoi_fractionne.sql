-- 0045 — un seul envoi fractionné par réservation (T2-08 : DAT-12, corrections après vérification indépendante).
-- Colonne ajoutée seulement (ENG-09) ; 0030 et 0041 ne sont pas modifiées ; contrainte NOT VALID puis VALIDATE.
--  - upload_id : identifiant du SEUL envoi fractionné autorisé pour la réservation. Il est lié au premier appel qui
--    demande l'URL d'une partie ; toute partie ou achèvement d'un autre identifiant est refusé. Sans cela, N
--    identifiants ouverts permettent N fois la taille réservée (3 × 5 Mio pour 6 Mio réservés).

ALTER TABLE reservations_stockage ADD COLUMN upload_id text;
ALTER TABLE reservations_stockage
  ADD CONSTRAINT reservations_stockage_upload_id_sur
  CHECK (upload_id IS NULL OR (length(upload_id) BETWEEN 1 AND 512 AND upload_id ~ '^[A-Za-z0-9._~-]+$' AND sans_secret(to_jsonb(upload_id)))) NOT VALID;
ALTER TABLE reservations_stockage VALIDATE CONSTRAINT reservations_stockage_upload_id_sur;

GRANT UPDATE (upload_id) ON reservations_stockage TO souverain_app;
