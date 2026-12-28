-- 0049 — reprise espacée des publications en échec (T2-08 : DAT-12, INV-04 ; corrections après vérification indépendante).
-- Colonnes ajoutées seulement (ENG-09) ; 0030, 0041, 0045 et 0048 ne sont pas modifiées.
--  - tentatives_publication : échecs consécutifs d'achèvement de la publication (remis à 0 à l'attestation).
--  - prochain_essai_publication : tant qu'elle est dans le futur, la réconciliation ne reprend pas la ligne ; NULL = à
--    reprendre à chaque tour. Sans cela, 200 lignes en échec permanent (application non provisionnée), les plus
--    anciennes, occupaient toute la page lue par la réconciliation et empêchaient une ligne saine d'être servie.
--    La réconciliation lit en outre les lignes les moins essayées d'abord.

ALTER TABLE reservations_stockage ADD COLUMN tentatives_publication integer NOT NULL DEFAULT 0;
ALTER TABLE reservations_stockage ADD COLUMN prochain_essai_publication timestamptz;

GRANT UPDATE (tentatives_publication, prochain_essai_publication) ON reservations_stockage TO souverain_app;
