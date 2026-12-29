-- 0081 — dépôt de l'archive d'un site statique (APP-03, APP-09, SEC-13, ADR-20) : registre des demandes d'URL présignée
-- vers la QUARANTAINE et de l'état de leur contrôle. Table nouvelle seulement (ENG-09). La quarantaine reste la seule
-- zone où l'archive est écrite par le client ; ce registre lie l'empreinte à l'organisation qui l'a demandée.
-- Aucune URL présignée, aucune clé n'est jamais écrite ici : l'URL est signée à la demande, jamais conservée.
CREATE TABLE depots_archive_site (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  taille bigint NOT NULL CHECK (taille > 0),
  -- DEMANDE : URL délivrée, archive attendue ; VERIFIE : structure, types, antivirus passés ; REFUSE : rejet sur le fond.
  etat text NOT NULL DEFAULT 'DEMANDE' CHECK (etat IN ('DEMANDE', 'VERIFIE', 'REFUSE')),
  refus_code text CHECK (refus_code IS NULL OR refus_code IN ('ARCHIVE_INVALID', 'ARCHIVE_TOO_LARGE', 'ARCHIVE_INFECTED', 'SITE_REFUSED')),
  inventaire jsonb CHECK (inventaire IS NULL OR jsonb_typeof(inventaire) = 'object'),
  demande_le timestamptz NOT NULL DEFAULT now(),
  expire_le timestamptz NOT NULL,
  verifie_le timestamptz,
  CONSTRAINT depots_archive_site_unique UNIQUE (organisation_id, sha256),
  CONSTRAINT depots_archive_site_expire_apres CHECK (expire_le > demande_le),
  CONSTRAINT depots_archive_site_etat_coherent CHECK (
    (etat = 'DEMANDE' AND refus_code IS NULL AND inventaire IS NULL AND verifie_le IS NULL)
    OR (etat = 'VERIFIE' AND refus_code IS NULL AND inventaire IS NOT NULL AND verifie_le IS NOT NULL)
    OR (etat = 'REFUSE' AND refus_code IS NOT NULL AND inventaire IS NULL AND verifie_le IS NOT NULL))
);
CREATE INDEX depots_archive_site_ouverts ON depots_archive_site (organisation_id, expire_le) WHERE etat = 'DEMANDE';
CREATE INDEX depots_archive_site_sha ON depots_archive_site (sha256);

GRANT SELECT, INSERT (organisation_id, sha256, taille, demande_le, expire_le) ON depots_archive_site TO souverain_app;
GRANT UPDATE (taille, etat, refus_code, inventaire, demande_le, expire_le, verifie_le) ON depots_archive_site TO souverain_app;
-- Purge des demandes expirées depuis longtemps (domaine/depots-archive-site.ts) : seule suppression admise.
GRANT DELETE ON depots_archive_site TO souverain_app;
