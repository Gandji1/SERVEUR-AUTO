-- 0041 — réservations de stockage liées à leur objet (T2-08 : DAT-11, DAT-12, corrections après seconde vérification).
-- Colonnes ajoutées seulement (ENG-09) ; 0030 n'est pas modifiée.
--  - type_declare : type déclaré à la réservation, relu à la promotion (jamais fourni par l'appelant) ;
--  - echeance : au-delà, une réservation encore RESERVEE est abandonnée et son quota rendu (purge périodique) ;
--  - chiffre : l'objet servi a été chiffré (DAT-14) ; relu quand une promotion est rejouée.
-- Les lignes existantes reçoivent une échéance d'une heure à partir de la migration.

ALTER TABLE reservations_stockage
  ADD COLUMN type_declare text CHECK (type_declare IN ('image/jpeg', 'image/png', 'image/gif', 'image/webp',
    'application/pdf', 'video/mp4', 'video/webm', 'text/plain')),
  ADD COLUMN echeance timestamptz NOT NULL DEFAULT now() + interval '1 hour',
  ADD COLUMN chiffre boolean NOT NULL DEFAULT false;

CREATE INDEX reservations_stockage_echeance ON reservations_stockage (echeance) WHERE etat = 'RESERVEE';

GRANT UPDATE (chiffre) ON reservations_stockage TO souverain_app;
