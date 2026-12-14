-- 0050 — PRF-04 (T2-12) : débits montants mesurés par région et par liaison (infra/reseau/mesure-montante.sh).
-- Table nouvelle seulement (ENG-09). On conserve le débit REÇU de chaque série, extrait de la sortie d'iperf3 par
-- le plan de contrôle (contracts/src/montant.ts) ; la sortie brute (adresses, cookie) n'est jamais stockée.
-- Un lot = les séries d'une liaison déposées ensemble ; seul le lot le plus récent de chaque liaison compte.
CREATE TABLE mesures_montantes (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  region text NOT NULL CHECK (region ~ '^[a-z0-9-]{1,63}$'),
  liaison text NOT NULL CHECK (liaison ~ '^[a-z0-9-]{1,63}$'),
  lot uuid NOT NULL,
  debit_mbps double precision NOT NULL CHECK (debit_mbps > 0 AND debit_mbps < 1e7),
  mesure_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mesures_montantes_sans_secret CHECK (sans_secret(jsonb_build_array(region, liaison)))
);
CREATE INDEX mesures_montantes_region ON mesures_montantes (region, liaison, mesure_le DESC);
GRANT SELECT, INSERT ON mesures_montantes TO souverain_app;
