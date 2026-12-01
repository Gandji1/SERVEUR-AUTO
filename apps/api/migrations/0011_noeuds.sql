-- 0011 — inscription et quarantaine des nœuds (CLU-04, CLU-07, CLU-08, E-20). Tables nouvelles seulement
-- (ENG-09). L'état désiré d'un nœud (noeuds) suit la machine contracts/machines/noeud.json, avec un événement à
-- chaque version (ADM-13) ; les observations (signal de vie, inventaire) vivent à part, sans version.
CREATE TABLE noeuds (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  inscription_ref uuid NOT NULL UNIQUE REFERENCES jetons_inscription (id),
  region text NOT NULL,
  roles text[] NOT NULL,
  etat text NOT NULL DEFAULT 'EN_ATTENTE' CHECK (etat IN ('EN_ATTENTE', 'INSCRIT', 'APPROUVE', 'ADMISSION', 'ACTIF',
    'CORDONNE', 'VIDANGE', 'MAINTENANCE', 'INJOIGNABLE', 'QUARANTAINE', 'RETIRE')),
  -- E-20 : empreinte de la clé d'endossement du TPM présentée à l'inscription, comparée à l'approbation.
  empreinte_ek text CHECK (empreinte_ek ~ '^[0-9a-f]{64}$'),
  nom_hote text CHECK (nom_hote ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
  -- Identité de l'agent : SHA-256 du secret remis une seule fois à l'inscription ; jamais le secret (ADM-12).
  identite_empreinte bytea UNIQUE CHECK (octet_length(identite_empreinte) = 32),
  identite_revoquee_le timestamptz,
  -- Le jeton d'amorçage de la grappe (usage unique) n'est remis qu'une fois, après approbation.
  adhesion_remise_le timestamptz,
  -- CLU-08 : secrets exposés par un nœud mis en quarantaine, à renouveler.
  renouvellement_requis boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT noeuds_sans_secret CHECK (
    region ~ '^[a-z0-9-]{1,63}$' AND array_to_string(roles, ',') ~ '^[a-z]{2,16}(,[a-z]{2,16})*$'
    AND sans_secret(jsonb_build_array(region, to_jsonb(roles), nom_hote, empreinte_ek)))
);
CREATE CONSTRAINT TRIGGER noeuds_evenement AFTER INSERT OR UPDATE ON noeuds
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_evenement('noeud');
CREATE TRIGGER noeuds_version BEFORE INSERT OR UPDATE ON noeuds FOR EACH ROW EXECUTE FUNCTION exiger_version();
CREATE TRIGGER noeuds_creation BEFORE INSERT ON noeuds FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER noeuds_identite BEFORE UPDATE ON noeuds FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER noeuds_logique BEFORE DELETE ON noeuds FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER noeuds_sans_vidage BEFORE TRUNCATE ON noeuds FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- CLU-07 : signal de vie (toutes les 10 s) et inventaire (chaque heure) : observations, sans événement.
CREATE TABLE signaux_noeuds (
  noeud_id uuid PRIMARY KEY REFERENCES noeuds (id),
  dernier_signal timestamptz NOT NULL,
  inventaire jsonb,
  inventaire_le timestamptz,
  CONSTRAINT signaux_sans_secret CHECK (inventaire IS NULL OR sans_secret(inventaire))
);

GRANT SELECT ON noeuds, signaux_noeuds TO souverain_app;
GRANT INSERT (inscription_ref, region, roles, version) ON noeuds TO souverain_app;
GRANT UPDATE (etat, empreinte_ek, nom_hote, identite_empreinte, identite_revoquee_le, adhesion_remise_le,
  renouvellement_requis, version) ON noeuds TO souverain_app;
GRANT INSERT, UPDATE (dernier_signal, inventaire, inventaire_le) ON signaux_noeuds TO souverain_app;
