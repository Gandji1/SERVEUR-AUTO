-- 0111 — D33, E-36 n° 4 (INV-04, INV-07) : file persistante des courriels sortants du pont (modèle M4). Table nouvelle.
-- Un message est écrit ici AVANT toute tentative d'envoi : une coupure externe ne perd rien. L'idempotence est dans la
-- base : (organisation, clé d'idempotence) est unique, et l'identifiant de message est unique. Le message complet
-- (réécrit, sans l'adresse interne) n'est conservé que tant qu'il reste à envoyer ; envoyé, échoué ou annulé, il est
-- effacé (la contrainte pont_sortants_message_si_a_envoyer l'impose) — la trace durable est pont_courriel_journal.
CREATE TABLE pont_sortants (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  region text NOT NULL DEFAULT region_locale() CHECK (length(region) BETWEEN 1 AND 63),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  alias_id uuid NOT NULL REFERENCES pont_alias (id),
  cle_idempotence text NOT NULL CHECK (length(cle_idempotence) BETWEEN 8 AND 200),
  message_id text NOT NULL UNIQUE CHECK (length(message_id) BETWEEN 3 AND 300),
  expediteur text NOT NULL CHECK (length(expediteur) BETWEEN 3 AND 254),
  destinataires jsonb NOT NULL CHECK (jsonb_typeof(destinataires) = 'array' AND jsonb_array_length(destinataires) >= 1),
  octets integer NOT NULL CHECK (octets >= 1),
  message bytea,
  etat text NOT NULL DEFAULT 'EN_ATTENTE' CHECK (etat IN ('EN_ATTENTE', 'EN_COURS', 'ENVOYE', 'ECHEC', 'ANNULE')),
  tentatives integer NOT NULL DEFAULT 0 CHECK (tentatives >= 0),
  prochaine_tentative timestamptz NOT NULL DEFAULT now(),
  bail_jusqua timestamptz,
  dernier_motif text CHECK (dernier_motif IS NULL OR dernier_motif ~ '^[A-Z][A-Z0-9_]{2,39}$'),
  depose_le timestamptz NOT NULL DEFAULT now(),
  envoye_le timestamptz,
  maj_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pont_sortants_cle_unique UNIQUE (organisation_id, cle_idempotence),
  CONSTRAINT pont_sortants_message_si_a_envoyer CHECK ((etat IN ('EN_ATTENTE', 'EN_COURS')) = (message IS NOT NULL)),
  CONSTRAINT pont_sortants_envoye_date CHECK ((etat = 'ENVOYE') = (envoye_le IS NOT NULL))
);
CREATE INDEX pont_sortants_a_envoyer ON pont_sortants (prochaine_tentative) WHERE etat IN ('EN_ATTENTE', 'EN_COURS');
CREATE INDEX pont_sortants_quota ON pont_sortants (organisation_id, depose_le);

GRANT SELECT, INSERT, UPDATE ON pont_sortants TO souverain_app;
