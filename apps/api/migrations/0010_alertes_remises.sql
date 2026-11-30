-- 0010 — SEC-07 : remise des alertes du secours aux astreintes, SÉPARÉE de la publication des événements (une
-- panne des astreintes ne bloque plus la file sortante). Une ligne par événement secours.* accepté par les
-- astreintes : une alerte non remise est retentée jusqu'à accusé de réception, et jamais remise deux fois. Ajout seul.
CREATE TABLE alertes_remises (
  evenement_id uuid PRIMARY KEY REFERENCES evenements_sortants (id),
  remise_le timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER alertes_remises_logique BEFORE DELETE ON alertes_remises FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
GRANT SELECT, INSERT (evenement_id) ON alertes_remises TO souverain_app;
