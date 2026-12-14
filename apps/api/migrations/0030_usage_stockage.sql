-- 0030 — usage du stockage d'objets (T2-08 : DAT-12). Tables nouvelles seulement (ENG-09).
-- L'usage « déjà utilisé » est tenu ICI, côté serveur : l'appelant ne le fournit jamais. Une réservation
-- s'inscrit par UPDATE conditionnel (octets + demande <= plafond) sur la ligne du locataire PUIS sur celle de
-- l'application : la ligne verrouillée sérialise les envois concurrents, donc deux envois simultanés ne
-- dépassent jamais le plafond. Le total du locataire couvre tous ses compartiments (toutes ses applications).

CREATE TABLE usage_locataire (
  organisation_id uuid PRIMARY KEY REFERENCES organisations (id),
  octets bigint NOT NULL DEFAULT 0 CHECK (octets >= 0)
);

CREATE TABLE usage_application (
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  application text NOT NULL CHECK (application ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'),
  octets bigint NOT NULL DEFAULT 0 CHECK (octets >= 0),
  PRIMARY KEY (organisation_id, application)
);

CREATE TABLE reservations_stockage (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  application text NOT NULL,
  -- Clé de l'objet dans la zone servie, une fois promu.
  cle text NOT NULL CHECK (length(cle) BETWEEN 1 AND 1000),
  octets bigint NOT NULL CHECK (octets > 0),
  etat text NOT NULL DEFAULT 'RESERVEE' CHECK (etat IN ('RESERVEE', 'CONFIRMEE', 'LIBEREE')),
  cree_le timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reservations_stockage_etat ON reservations_stockage (etat, cree_le);

GRANT SELECT, INSERT, UPDATE ON usage_locataire, usage_application TO souverain_app;
GRANT SELECT, INSERT ON reservations_stockage TO souverain_app;
GRANT UPDATE (etat, octets) ON reservations_stockage TO souverain_app;
