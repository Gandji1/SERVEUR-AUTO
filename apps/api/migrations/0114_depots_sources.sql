-- 0114 — APP-03, APP-05, APP-06, SEC-13 : dépôts de CODE et de BASE par envoi multipartie reprenable (décision de
-- l'utilisateur du 2026-12-29, à signer par le MOA). Table nouvelle seulement (ENG-09). Le registre lie l'empreinte SHA-256
-- de l'archive (ou de l'export de base) à l'organisation, suit l'envoi par parts, puis la vérification en flux (somme,
-- structure, antivirus) et enfin la liaison à une version de code (paire code + base, migration 0115).
-- Aucune URL présignée, aucune clé, aucun secret ici : les URL sont signées à la demande, jamais conservées. L'identifiant
-- d'envoi multipartie (upload_id) est une désignation côté stockage, sans pouvoir par lui-même.
CREATE TABLE depots_sources (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  -- code : paquet de sources (zip, tar, tar.gz) ; base : migration ou export (sql, sql.gz, dump, ou paquet contenant db/).
  nature text NOT NULL CHECK (nature IN ('code', 'base')),
  format text NOT NULL CHECK (format IN ('zip', 'tar', 'tar.gz', 'sql', 'sql.gz', 'dump')),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  taille bigint NOT NULL CHECK (taille > 0),
  partie_octets bigint NOT NULL CHECK (partie_octets >= 5242880),
  parties integer NOT NULL CHECK (parties BETWEEN 1 AND 10000),
  cle text NOT NULL CHECK (cle ~ '^q/sources/[0-9a-f-]{36}/[0-9a-f]{64}$'),
  upload_id text CHECK (upload_id IS NULL OR length(upload_id) BETWEEN 1 AND 500),
  -- sommes SHA-256 déclarées part par part : {"1": "<hex>", ...} ; vérifiées en flux avec la somme totale.
  parts_sha256 jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(parts_sha256) = 'object'),
  limites jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(limites) = 'object'),
  -- DEMANDE : envoi en cours ; ENVOYE : parts assemblées ; VERIFIE : somme, structure, antivirus passés ; REFUSE : rejet ;
  -- LIE : lié à une version de code ; ABANDONNE : envoi abandonné par le client.
  etat text NOT NULL DEFAULT 'DEMANDE' CHECK (etat IN ('DEMANDE', 'ENVOYE', 'VERIFIE', 'REFUSE', 'LIE', 'ABANDONNE')),
  refus_code text CHECK (refus_code IS NULL OR refus_code IN ('ARCHIVE_INVALID', 'ARCHIVE_TOO_LARGE', 'ARCHIVE_BOMB',
    'ARCHIVE_INFECTED', 'CHECKSUM_MISMATCH', 'BASE_REFUSED', 'SOURCE_REFUSED')),
  refus_partie integer CHECK (refus_partie IS NULL OR refus_partie >= 1),
  inventaire jsonb CHECK (inventaire IS NULL OR jsonb_typeof(inventaire) = 'object'),
  application_id uuid REFERENCES applications (id),
  -- image construite à partir de ce paquet (APP-05) : dépôt du registre interne et empreinte.
  image_depot text CHECK (image_depot IS NULL OR length(image_depot) BETWEEN 3 AND 300),
  image_empreinte text CHECK (image_empreinte IS NULL OR image_empreinte ~ '^sha256:[0-9a-f]{64}$'),
  demande_le timestamptz NOT NULL DEFAULT now(),
  expire_le timestamptz NOT NULL,
  envoye_le timestamptz,
  verifie_le timestamptz,
  lie_le timestamptz,
  CONSTRAINT depots_sources_unique UNIQUE (organisation_id, nature, sha256),
  CONSTRAINT depots_sources_expire_apres CHECK (expire_le > demande_le),
  CONSTRAINT depots_sources_refus_coherent CHECK ((etat = 'REFUSE') = (refus_code IS NOT NULL)),
  CONSTRAINT depots_sources_image_coherente CHECK ((image_depot IS NULL) = (image_empreinte IS NULL))
);
CREATE INDEX depots_sources_organisation ON depots_sources (organisation_id, etat);
CREATE INDEX depots_sources_application ON depots_sources (application_id) WHERE application_id IS NOT NULL;
GRANT SELECT, INSERT (organisation_id, nature, format, sha256, taille, partie_octets, parties, cle, upload_id, limites,
  demande_le, expire_le, application_id) ON depots_sources TO souverain_app;
GRANT UPDATE (format, taille, partie_octets, parties, upload_id, parts_sha256, limites, etat, refus_code, refus_partie,
  inventaire, application_id, image_depot, image_empreinte, demande_le, expire_le, envoye_le, verifie_le, lie_le)
  ON depots_sources TO souverain_app;
-- Purge des dépôts échus et non liés (domaine/depots-sources.ts) : seule suppression admise.
GRANT DELETE ON depots_sources TO souverain_app;

-- ADM-12 : les colonnes de texte sont couvertes par le contrôle de secret (NOT VALID puis VALIDATE, ENG-09).
ALTER TABLE depots_sources ADD CONSTRAINT depots_sources_sans_secret
  CHECK (sans_secret(jsonb_build_array(nature, format, sha256, cle, upload_id, image_depot, image_empreinte))
    AND sans_secret(parts_sha256) AND sans_secret(limites) AND sans_secret(coalesce(inventaire, '{}'::jsonb))) NOT VALID;
ALTER TABLE depots_sources VALIDATE CONSTRAINT depots_sources_sans_secret;
