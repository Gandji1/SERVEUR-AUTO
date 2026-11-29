-- 0002 — règles transverses de l'API (T1-08 : API-04, API-05, API-06 ; E-14, E-22).
-- Compatible avec le code précédent (ENG-09) : tables nouvelles et colonne facultative seulement.

-- API-06 : chaque événement porte l'organisation concernée, pour le temps réel et les crochets d'un seul
-- locataire. NULL : événement de la plateforme, jamais diffusé à un locataire.
ALTER TABLE evenements_sortants ADD COLUMN organisation_id uuid REFERENCES organisations (id);
CREATE INDEX evenements_par_organisation ON evenements_sortants (organisation_id, id);
GRANT INSERT (organisation_id) ON evenements_sortants TO souverain_app;

-- E-22 : réponses d'idempotence conservées 24 h ; purge par l'application.
CREATE INDEX idempotence_par_date ON idempotence (cree_le);

-- API-04 : opération longue — réponse 202 et tâche suivie (machine contracts/machines/tache.json).
CREATE TABLE taches (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid REFERENCES organisations (id),
  type text NOT NULL CHECK (type ~ '^[a-z]+\.[a-z_]+$'),
  parametres jsonb NOT NULL DEFAULT '{}'::jsonb CONSTRAINT taches_parametres_sans_secret CHECK (sans_secret(parametres)),
  ressource_id uuid,
  etat text NOT NULL DEFAULT 'EN_FILE'
    CHECK (etat IN ('EN_FILE', 'EN_COURS', 'COMPENSATION', 'REUSSIE', 'COMPENSEE', 'ANNULEE', 'ECHOUEE')),
  tentatives integer NOT NULL DEFAULT 0 CHECK (tentatives BETWEEN 0 AND 10),
  erreur_code text CHECK (erreur_code ~ '^[A-Z][A-Z0-9_]+$'),
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  maj_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT taches_sans_secret CHECK (sans_secret(jsonb_build_array(type, erreur_code)))
);
CREATE INDEX taches_en_file ON taches (cree_le) WHERE etat = 'EN_FILE';

-- API-05 : jetons d'API à portée limitée, expirables (≤ 366 jours, jamais sans échéance) et révocables.
-- Seule l'empreinte SHA-256 est stockée (ADM-12) ; le jeton n'est montré qu'une fois, à la création.
CREATE TABLE jetons_api (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  cree_par uuid NOT NULL REFERENCES utilisateurs (id),
  -- API-05 : jeton créé par un autre jeton ; il ne lui survit pas (révocation en cascade, échéance bornée).
  parent_id uuid REFERENCES jetons_api (id),
  nom text NOT NULL CHECK (length(nom) BETWEEN 1 AND 100),
  portees text[] NOT NULL CHECK (cardinality(portees) BETWEEN 1 AND 32
    AND array_to_string(portees, ',') ~ '^[a-z]+:(lire|ecrire|gerer)(,[a-z]+:(lire|ecrire|gerer))*$'),
  empreinte bytea NOT NULL UNIQUE CHECK (octet_length(empreinte) = 32),
  expire_le timestamptz NOT NULL,
  revoque_le timestamptz,
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CHECK (expire_le > cree_le AND expire_le <= cree_le + interval '366 days'),
  CHECK (revoque_le IS NULL OR revoque_le >= cree_le),
  CONSTRAINT jetons_api_sans_secret CHECK (sans_secret(jsonb_build_array(nom, to_jsonb(portees))))
);

-- API-06 : crochets sortants signés. Le secret de signature n'est jamais stocké : il est dérivé de la clé
-- maîtresse du déploiement (secret SOPS) et de (id, rotation) ; une rotation incrémente la génération.
CREATE TABLE crochets (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  url text NOT NULL CHECK (url ~ '^https://[^/@\s]+(/[^\s]*)?$' AND length(url) <= 2048),
  types text[] NOT NULL CHECK (cardinality(types) BETWEEN 1 AND 64),
  rotation integer NOT NULL DEFAULT 1 CHECK (rotation >= 1),
  etat text NOT NULL DEFAULT 'ACTIF' CHECK (etat IN ('ACTIF', 'DESACTIVE')),
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  supprime_le timestamptz,
  CONSTRAINT crochets_sans_secret CHECK (sans_secret(jsonb_build_array(url, to_jsonb(types))))
);

-- Journal opérationnel des remises (pas un état désiré) : reprises bornées à 8 tentatives. Une tentative
-- est comptée dès sa prise en charge (bail) : une panne pendant l'envoi ne rend pas la tentative gratuite.
-- Index pour la règle de désactivation (10 dernières remises abandonnées).
CREATE TABLE livraisons_crochet (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  crochet_id uuid NOT NULL REFERENCES crochets (id),
  evenement_id uuid NOT NULL REFERENCES evenements_sortants (id),
  etat text NOT NULL DEFAULT 'EN_ATTENTE' CHECK (etat IN ('EN_ATTENTE', 'LIVREE', 'ABANDONNEE')),
  tentatives integer NOT NULL DEFAULT 0 CHECK (tentatives BETWEEN 0 AND 8),
  prochaine_tentative timestamptz NOT NULL DEFAULT now(),
  dernier_statut integer CHECK (dernier_statut BETWEEN 100 AND 599),
  derniere_erreur text CHECK (derniere_erreur ~ '^[A-Z][A-Z0-9_]+$'),
  cree_le timestamptz NOT NULL DEFAULT now(),
  UNIQUE (crochet_id, evenement_id),
  CONSTRAINT livraisons_sans_secret CHECK (sans_secret(to_jsonb(derniere_erreur)))
);
CREATE INDEX jetons_api_par_parent ON jetons_api (parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX livraisons_dues ON livraisons_crochet (prochaine_tentative) WHERE etat = 'EN_ATTENTE';
CREATE INDEX livraisons_par_crochet ON livraisons_crochet (crochet_id, id);

-- ADM-13 : tâches, jetons et crochets sont des agrégats (version + événement dans la même transaction).
CREATE CONSTRAINT TRIGGER taches_evenement AFTER INSERT OR UPDATE ON taches
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_evenement('tache');
CREATE CONSTRAINT TRIGGER jetons_api_evenement AFTER INSERT OR UPDATE ON jetons_api
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_evenement('jeton_api');
CREATE CONSTRAINT TRIGGER crochets_evenement AFTER INSERT OR UPDATE ON crochets
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_evenement('crochet');
CREATE TRIGGER taches_version BEFORE INSERT OR UPDATE ON taches FOR EACH ROW EXECUTE FUNCTION exiger_version();
CREATE TRIGGER jetons_api_version BEFORE INSERT OR UPDATE ON jetons_api FOR EACH ROW EXECUTE FUNCTION exiger_version();
CREATE TRIGGER crochets_version BEFORE INSERT OR UPDATE ON crochets FOR EACH ROW EXECUTE FUNCTION exiger_version();

-- ADM-11 : identité datée de l'instant de création, immuable, suppression logique seulement (TRUNCATE compris).
CREATE TRIGGER taches_creation BEFORE INSERT ON taches FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le', 'maj_le');
CREATE TRIGGER jetons_api_creation BEFORE INSERT ON jetons_api FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER crochets_creation BEFORE INSERT ON crochets FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER livraisons_creation BEFORE INSERT ON livraisons_crochet FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER taches_identite BEFORE UPDATE ON taches FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER jetons_api_identite BEFORE UPDATE ON jetons_api FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER crochets_identite BEFORE UPDATE ON crochets FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER livraisons_identite BEFORE UPDATE ON livraisons_crochet FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER taches_logique BEFORE DELETE ON taches FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER jetons_api_logique BEFORE DELETE ON jetons_api FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER crochets_logique BEFORE DELETE ON crochets FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER livraisons_logique BEFORE DELETE ON livraisons_crochet FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER taches_sans_vidage BEFORE TRUNCATE ON taches FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER jetons_api_sans_vidage BEFORE TRUNCATE ON jetons_api FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER crochets_sans_vidage BEFORE TRUNCATE ON crochets FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER livraisons_sans_vidage BEFORE TRUNCATE ON livraisons_crochet FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- API-05 : une révocation est définitive (même pour le propriétaire des tables).
CREATE FUNCTION revocation_definitive() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.revoque_le IS NOT NULL AND NEW.revoque_le IS DISTINCT FROM OLD.revoque_le THEN
    RAISE EXCEPTION 'API-05 : un jeton révoqué le reste' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER jetons_api_revocation BEFORE UPDATE ON jetons_api FOR EACH ROW EXECUTE FUNCTION revocation_definitive();

-- Droits du rôle applicatif : aucune modification de l'identité, de l'empreinte ou des portées d'un jeton.
GRANT SELECT ON taches, jetons_api, crochets, livraisons_crochet TO souverain_app;
GRANT INSERT (organisation_id, type, parametres, ressource_id) ON taches TO souverain_app;
GRANT INSERT (organisation_id, cree_par, parent_id, nom, portees, empreinte, expire_le) ON jetons_api TO souverain_app;
GRANT INSERT (organisation_id, url, types) ON crochets TO souverain_app;
GRANT INSERT (crochet_id, evenement_id) ON livraisons_crochet TO souverain_app;
GRANT UPDATE (etat, tentatives, erreur_code, ressource_id, version, maj_le) ON taches TO souverain_app;
GRANT UPDATE (revoque_le, version) ON jetons_api TO souverain_app;
GRANT UPDATE (url, types, rotation, etat, version, supprime_le) ON crochets TO souverain_app;
GRANT UPDATE (etat, tentatives, prochaine_tentative, dernier_statut, derniere_erreur) ON livraisons_crochet TO souverain_app;
