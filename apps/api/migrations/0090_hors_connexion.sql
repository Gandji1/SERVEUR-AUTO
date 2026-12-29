-- 0090 — T4-07 (APP-17, CLI-24, CLI-30 ; E-16, E-23 §3) : registre des écritures différées reçues d'un client hors
-- connexion. Tables nouvelles seulement (ENG-09). Une écriture hors connexion est identifiée par la clé d'idempotence
-- que le client a tirée AVANT de l'envoyer : la même clé rejouée (coupure après application, avant l'accusé) rend le
-- même résultat et n'écrit rien de plus. Ce registre ne s'efface pas : une file peut rester 35 jours chez le client
-- (DUREE_CONSERVATION_JOURS), bien au-delà des 24 h de l'idempotence ordinaire de l'API.
CREATE TABLE actions_hors_connexion (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  application_id uuid NOT NULL REFERENCES applications (id),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  principal text NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  cle uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('document.ecrire', 'document.supprimer')),
  cible text NOT NULL CHECK (cible ~ '^[A-Za-z0-9._~:@/-]{1,200}$'),
  base_version integer CHECK (base_version >= 1),
  -- SHA-256 du corps reçu : même clé et autre corps = refus (E-22 : 422), jamais un second effet.
  empreinte text NOT NULL CHECK (empreinte ~ '^[0-9a-f]{64}$'),
  statut text NOT NULL CHECK (statut IN ('appliquee', 'conflit', 'refusee')),
  version_resultante integer CHECK (version_resultante >= 1),
  detail text CHECK (length(detail) <= 500),
  cree_le_client timestamptz NOT NULL,
  recu_le timestamptz NOT NULL DEFAULT now(),
  UNIQUE (application_id, principal, cle)
);
CREATE INDEX actions_hors_connexion_cible ON actions_hors_connexion (application_id, cible);

-- Le registre est en ajout seul : aucune ligne ne se modifie ni ne s'efface (INV-04 : une écriture acceptée laisse sa trace).
CREATE FUNCTION actions_hors_connexion_ajout_seul() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'T4-07 : le registre des écritures hors connexion est en ajout seul' USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER actions_hors_connexion_immuable BEFORE UPDATE OR DELETE ON actions_hors_connexion
  FOR EACH ROW EXECUTE FUNCTION actions_hors_connexion_ajout_seul();
CREATE TRIGGER actions_hors_connexion_sans_vidage BEFORE TRUNCATE ON actions_hors_connexion
  FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

GRANT SELECT, INSERT ON actions_hors_connexion TO souverain_app;
