-- 0026 — passerelles HTTPS et pare-feu applicatif (T2-05 : PKI-07, SEC-10). Tables nouvelles seulement (ENG-09).
-- La configuration des passerelles est GÉNÉRÉE depuis ces lignes (apps/api/src/domaine/passerelles.ts) : la route
-- d'un site vient du registre seul, jamais d'une résolution DNS du locataire (E-14 §1, INV-05).

CREATE TABLE routes_passerelle (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  -- Nom complet servi par la passerelle (minuscules, étiquettes DNS) ; un nom, une route.
  nom text NOT NULL UNIQUE
    CHECK (nom ~ '^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
  region text NOT NULL CHECK (region ~ '^[a-z][a-z0-9-]{1,30}$'),
  -- Amont : adresse IP littérale et port. Aucun nom : la passerelle ne résout jamais le DNS d'un locataire.
  amont text NOT NULL CHECK (amont ~ '^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]{2,39}\]):\d{1,5}$'),
  -- SEC-10 : début de la période de détection ; le niveau 1 bloque dès cet instant, J+14 pour les autres (E-10 §5).
  en_ligne_le timestamptz NOT NULL DEFAULT now(),
  niveau_crs smallint NOT NULL DEFAULT 2 CHECK (niveau_crs BETWEEN 1 AND 4),
  websocket boolean NOT NULL DEFAULT false,
  corps_max_octets bigint NOT NULL DEFAULT 26214400 CHECK (corps_max_octets BETWEEN 1024 AND 1073741824),
  debit_par_minute integer NOT NULL DEFAULT 600 CHECK (debit_par_minute BETWEEN 1 AND 100000),
  actif boolean NOT NULL DEFAULT true,
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT routes_passerelle_sans_secret CHECK (sans_secret(jsonb_build_array(nom, region, amont)))
);

-- SEC-10 : « liste de dérogations par site, datée et approuvée ». Une dérogation maintient le blocage au niveau
-- indiqué (au plus 3) jusqu'à sa date de fin ; sans approbateur, date d'approbation ou fin, elle n'existe pas.
-- Le champ d'approbation porte l'identité de l'approbateur réel : la plateforme n'en invente jamais.
CREATE TABLE derogations_waf (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  route_id uuid NOT NULL REFERENCES routes_passerelle (id),
  niveau_bloquant_max smallint NOT NULL CHECK (niveau_bloquant_max BETWEEN 1 AND 3),
  motif text NOT NULL CHECK (length(motif) BETWEEN 10 AND 500),
  approuvee_par text NOT NULL CHECK (length(approuvee_par) BETWEEN 1 AND 200),
  approuvee_le timestamptz NOT NULL,
  valable_jusqu timestamptz NOT NULL,
  revoquee_le timestamptz,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT derogations_waf_datee CHECK (valable_jusqu > approuvee_le),
  CONSTRAINT derogations_waf_sans_secret CHECK (sans_secret(jsonb_build_array(motif, approuvee_par)))
);
CREATE INDEX derogations_waf_route ON derogations_waf (route_id);

GRANT SELECT, INSERT, UPDATE ON routes_passerelle TO souverain_app;
GRANT SELECT, INSERT ON derogations_waf TO souverain_app;
-- Une dérogation ne se modifie pas : elle se révoque, ou elle expire.
GRANT UPDATE (revoquee_le) ON derogations_waf TO souverain_app;
