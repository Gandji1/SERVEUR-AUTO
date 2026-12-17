-- 0048 — publication d'un objet confirmé, à achever (T2-08 : DAT-12, INV-04 ; corrections après vérification indépendante).
-- Colonne ajoutée seulement (ENG-09) ; 0030, 0041 et 0045 ne sont pas modifiées.
--  - a_publier_depuis : renseignée à la CONFIRMATION (et à la purge d'une réservation abandonnée) tant que la copie de
--    l'objet contrôlé vers sa clé servie (ou le nettoyage de sa publication `_publication/<réservation>`) n'est pas
--    attesté. NULL = rien à achever (les lignes existantes, déjà publiées sous l'ancien parcours, restent NULL).
--    La purge périodique réconcilie les lignes dont la date est antérieure au délai de grâce : un arrêt du processus
--    entre la confirmation et la copie ne laisse ainsi ni objet servi absent ou ancien, ni publication orpheline.

ALTER TABLE reservations_stockage ADD COLUMN a_publier_depuis timestamptz;

CREATE INDEX reservations_stockage_a_publier ON reservations_stockage (a_publier_depuis) WHERE a_publier_depuis IS NOT NULL;

GRANT UPDATE (a_publier_depuis) ON reservations_stockage TO souverain_app;
