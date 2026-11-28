-- 0001 — socle du plan de contrôle (TDR §12 ; ADM-11, ADM-12, ADM-13, ADM-06 ; E-15, E-21, E-22).
-- Identifiants UUID v7 natifs (PostgreSQL 18), dates timestamptz en UTC, suppression logique.
-- Aucun secret en clair : seules des références (*_ref) ou des empreintes (*_empreinte) (ADM-12).

CREATE TABLE organisations (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  identifiant text NOT NULL CHECK (identifiant ~ '^[a-z0-9](?:[a-z0-9]|-(?!-)){0,61}[a-z0-9]$'),
  nom text NOT NULL CHECK (length(nom) BETWEEN 2 AND 200),
  etat text NOT NULL DEFAULT 'ACTIVE' CHECK (etat IN ('ACTIVE', 'SUSPENDUE', 'SUPPRIMEE')),
  quotas jsonb NOT NULL DEFAULT '{}'::jsonb,
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  supprime_le timestamptz
);
CREATE UNIQUE INDEX organisations_identifiant ON organisations (identifiant) WHERE supprime_le IS NULL;

-- Les comptes vivent dans Keycloak (E-31) : la plateforme ne garde que le sujet OIDC et les appartenances.
CREATE TABLE utilisateurs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  sujet_oidc text NOT NULL UNIQUE,
  realm text NOT NULL CHECK (realm IN ('plateforme', 'locataires')),
  etat text NOT NULL DEFAULT 'ACTIF' CHECK (etat IN ('ACTIF', 'SUSPENDU')),
  cree_le timestamptz NOT NULL DEFAULT now(),
  supprime_le timestamptz
);

CREATE TABLE appartenances (
  utilisateur_id uuid NOT NULL REFERENCES utilisateurs (id),
  organisation_id uuid REFERENCES organisations (id),
  role text NOT NULL CHECK (role IN ('super_administrateur', 'operateur', 'support', 'auditeur', 'proprietaire', 'developpeur')),
  cree_le timestamptz NOT NULL DEFAULT now(),
  -- Rôles plateforme sans organisation, rôles locataires avec.
  CHECK ((role IN ('proprietaire', 'developpeur')) = (organisation_id IS NOT NULL))
);
CREATE UNIQUE INDEX appartenances_couple ON appartenances (utilisateur_id, coalesce(organisation_id, '00000000-0000-0000-0000-000000000000'::uuid), role);

CREATE TABLE domaines (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  etiquette text NOT NULL CHECK (etiquette ~ '^(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9]|-(?!-)){0,61}[a-z0-9]$'),
  extension text NOT NULL,
  organisation_id uuid REFERENCES organisations (id),
  etat text NOT NULL CHECK (etat IN ('DISPONIBLE', 'RESERVE', 'ACTIF', 'EXPIRATION_PROCHE', 'GRACE', 'RETENTION',
    'QUARANTAINE', 'SUSPENDU', 'GRACE_SUSPENDUE', 'TRANSFERT_EN_ATTENTE', 'BLOQUE')),
  generation integer NOT NULL DEFAULT 1 CHECK (generation >= 1),
  echeance timestamptz,
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  supprime_le timestamptz
);
-- E-21 : unicité partielle — un nom redevenu disponible peut être ré-enregistré (DNS-03, DNS-06).
CREATE UNIQUE INDEX domaines_nom_tenu ON domaines (etiquette, extension) WHERE etat <> 'DISPONIBLE' AND supprime_le IS NULL;

CREATE TABLE jetons_inscription (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  jeton_empreinte bytea NOT NULL UNIQUE,          -- SHA-256 du jeton ; le jeton n'est jamais stocké (ADM-12)
  region text NOT NULL,
  roles text[] NOT NULL,
  expire_le timestamptz NOT NULL,
  consomme_le timestamptz,
  cree_le timestamptz NOT NULL DEFAULT now()
);

-- E-22 : idempotence avec portée (organisation, principal, opération, clé), empreinte du corps, 24 h.
CREATE TABLE idempotence (
  portee text NOT NULL,
  cle text NOT NULL,
  corps_empreinte bytea NOT NULL,
  etat text NOT NULL CHECK (etat IN ('EN_COURS', 'TERMINEE')),
  statut integer,
  reponse jsonb,
  cree_le timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (portee, cle)
);

-- ADM-13 : l'événement est écrit dans la même transaction que l'état (modèle M3).
CREATE TABLE evenements_sortants (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  agregat_type text NOT NULL,
  agregat_id uuid NOT NULL,
  sequence bigint NOT NULL,
  type text NOT NULL CHECK (type ~ '^[a-z]+\.[a-z_]+$'),
  version integer NOT NULL DEFAULT 1,
  donnees jsonb NOT NULL,
  correlation text NOT NULL,
  survenu_le timestamptz NOT NULL DEFAULT now(),
  publie_le timestamptz,
  UNIQUE (agregat_type, agregat_id, sequence)
);
CREATE INDEX evenements_a_publier ON evenements_sortants (survenu_le) WHERE publie_le IS NULL;

-- ADM-06 : journal d'audit chaîné par empreintes, non modifiable depuis l'application.
CREATE TABLE journal_audit (
  numero bigserial PRIMARY KEY,
  id uuid NOT NULL DEFAULT uuidv7() UNIQUE,
  auteur text NOT NULL,
  action text NOT NULL,
  ressource text NOT NULL,
  avant jsonb,
  apres jsonb,
  adresse inet,
  date timestamptz NOT NULL DEFAULT now(),
  empreinte_precedente bytea NOT NULL,
  empreinte bytea NOT NULL
);

CREATE FUNCTION journal_audit_chainer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE precedente bytea;
BEGIN
  -- Verrou de table : une seule insertion à la fois, la chaîne reste totale même sous concurrence.
  LOCK TABLE journal_audit IN SHARE ROW EXCLUSIVE MODE;
  SELECT empreinte INTO precedente FROM journal_audit ORDER BY numero DESC LIMIT 1;
  NEW.empreinte_precedente := coalesce(precedente, '\x00'::bytea);
  NEW.empreinte := sha256(NEW.empreinte_precedente || convert_to(
    concat_ws('|', NEW.id, NEW.auteur, NEW.action, NEW.ressource, NEW.avant::text, NEW.apres::text,
              NEW.adresse::text, to_char(NEW.date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')), 'UTF8'));
  RETURN NEW;
END $$;
CREATE TRIGGER journal_audit_chainage BEFORE INSERT ON journal_audit FOR EACH ROW EXECUTE FUNCTION journal_audit_chainer();

CREATE FUNCTION journal_audit_immuable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'journal_audit est en ajout seul (ADM-06)';
END $$;
CREATE TRIGGER journal_audit_ajout_seul BEFORE UPDATE OR DELETE OR TRUNCATE ON journal_audit
  FOR EACH STATEMENT EXECUTE FUNCTION journal_audit_immuable();
