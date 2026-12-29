-- 0112 — D33, E-36 n° 8 (SVC-11) : journal de tout courrier qui franchit le pont, accepté, refusé, envoyé, reporté,
-- échoué ou annulé, en AJOUT SEUL. Jamais le corps, jamais l'objet, jamais une adresse de destinataire : les domaines
-- de destination, le nombre de destinataires et le volume suffisent à constater un abus. Jamais l'adresse interne.
CREATE TABLE pont_courriel_journal (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  region text NOT NULL DEFAULT region_locale() CHECK (length(region) BETWEEN 1 AND 63),
  instant timestamptz NOT NULL DEFAULT now(),
  direction text NOT NULL CHECK (direction IN ('SORTANT', 'ENTRANT')),
  decision text NOT NULL CHECK (decision IN ('ACCEPTE', 'REFUSE', 'REJEU', 'ENVOYE', 'REPORTE', 'ECHEC', 'ANNULE', 'LIVRE')),
  motif text CHECK (motif IS NULL OR motif ~ '^[A-Z][A-Z0-9_]{2,39}$'),
  organisation_id uuid REFERENCES organisations (id),
  alias_local text CHECK (alias_local IS NULL OR length(alias_local) <= 64),
  sortant_id uuid,
  message_id text CHECK (message_id IS NULL OR length(message_id) <= 300),
  domaines jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(domaines) = 'array'),
  nb_destinataires integer NOT NULL DEFAULT 0 CHECK (nb_destinataires >= 0),
  octets integer NOT NULL DEFAULT 0 CHECK (octets >= 0),
  CONSTRAINT pont_journal_motif_du_refus CHECK ((decision IN ('REFUSE', 'REPORTE', 'ECHEC', 'ANNULE')) = (motif IS NOT NULL))
);
CREATE INDEX pont_journal_instant ON pont_courriel_journal (instant);
CREATE INDEX pont_journal_organisation ON pont_courriel_journal (organisation_id, instant);

CREATE FUNCTION pont_courriel_journal_ajout_seul() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'SVC-11 : le journal du pont de courriel est en ajout seul (%)', TG_OP USING ERRCODE = '42501';
END
$$;
CREATE TRIGGER pont_courriel_journal_immuable BEFORE UPDATE OR DELETE ON pont_courriel_journal
  FOR EACH ROW EXECUTE FUNCTION pont_courriel_journal_ajout_seul();
CREATE TRIGGER pont_courriel_journal_sans_vidage BEFORE TRUNCATE ON pont_courriel_journal
  FOR EACH STATEMENT EXECUTE FUNCTION pont_courriel_journal_ajout_seul();

GRANT SELECT, INSERT ON pont_courriel_journal TO souverain_app;
