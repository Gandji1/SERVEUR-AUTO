-- 0027 — applications et moteur de déploiement (T2-11 : APP-01, APP-02, APP-03, APP-05, APP-06). Tables
-- nouvelles seulement (ENG-09). L'état d'une application suit contracts/machines/application.json, avec un
-- événement à chaque version (ADM-13). Les ressources créées hors de la base sont INSCRITES AVANT leur
-- création, dans une transaction à part de celle de la tâche : si la tâche échoue et que sa transaction est
-- annulée, l'inscription demeure et la compensation sait quoi retirer (APP-01 : aucun reliquat orphelin).

CREATE TABLE applications (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  -- Le nom réservé dans le registre (DNS-06) : une application, un nom.
  nom_id uuid NOT NULL UNIQUE REFERENCES noms (id),
  -- Identifiant technique « <nom>-<hex8> » : nom d'espace « t-<identifiant> », compte « app-<identifiant> ».
  -- Le suffixe aléatoire évite qu'un nom libéré puis repris retrouve les ressources d'un précédent titulaire.
  identifiant_technique text NOT NULL UNIQUE CHECK (identifiant_technique ~ '^[a-z0-9][a-z0-9-]{0,39}-[0-9a-f]{8}$'),
  nom text NOT NULL CHECK (nom ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
  domaine text NOT NULL CHECK (length(domaine) BETWEEN 3 AND 253),
  classe text NOT NULL CHECK (classe IN ('statique', 'bronze', 'argent', 'or')),
  etat text NOT NULL DEFAULT 'BROUILLON' CHECK (etat IN ('BROUILLON', 'PROVISIONNEMENT', 'EN_SERVICE', 'DEGRADEE',
    'ARRETEE', 'DESACTIVEE', 'SUSPENDUE', 'MISE_A_JOUR', 'RETOUR_ARRIERE', 'ECHEC', 'SUPPRESSION', 'RETENTION',
    'SUPPRIMEE')),
  -- Le manifeste validé (APP-04), sans secret : les secrets ne passent jamais par lui.
  manifeste jsonb NOT NULL CONSTRAINT applications_manifeste_sans_secret CHECK (sans_secret(manifeste)),
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  maj_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT applications_sans_secret CHECK (sans_secret(jsonb_build_array(identifiant_technique, nom, domaine)))
);
CREATE INDEX applications_organisation ON applications (organisation_id);
CREATE CONSTRAINT TRIGGER applications_evenement AFTER INSERT OR UPDATE ON applications
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_evenement('application');
CREATE TRIGGER applications_version BEFORE INSERT OR UPDATE ON applications FOR EACH ROW EXECUTE FUNCTION exiger_version();
CREATE TRIGGER applications_creation BEFORE INSERT ON applications FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le', 'maj_le');
CREATE TRIGGER applications_identite BEFORE UPDATE ON applications FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER applications_logique BEFORE DELETE ON applications FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER applications_sans_vidage BEFORE TRUNCATE ON applications FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- APP-05, APP-06 : une ligne par version déployée. L'image est désignée par son empreinte ; la preuve de sa
-- chaîne (SBOM, analyse, signature) est celle qui a été vérifiée AVANT le déploiement. Sauvegarde et migration
-- sont renseignées seulement quand la version comporte une migration de base (étape explicite, APP-06).
CREATE TABLE deploiements (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  application_id uuid NOT NULL REFERENCES applications (id),
  numero integer NOT NULL CHECK (numero >= 1),
  source jsonb NOT NULL,
  image text NOT NULL CHECK (image ~ '@sha256:[0-9a-f]{64}$' AND length(image) <= 512),
  empreinte_image text NOT NULL CHECK (empreinte_image ~ '^sha256:[0-9a-f]{64}$'),
  sbom_sha256 text CHECK (sbom_sha256 ~ '^[0-9a-f]{64}$'),
  analyse_vulnerabilites jsonb,
  cle_signature text CHECK (cle_signature ~ '^[0-9a-f]{64}$'),
  sauvegarde_id text CHECK (sauvegarde_id IS NULL OR length(sauvegarde_id) BETWEEN 1 AND 200),
  migration_jouee text CHECK (migration_jouee IS NULL OR length(migration_jouee) BETWEEN 1 AND 200),
  etat text NOT NULL DEFAULT 'PREPARE' CHECK (etat IN ('PREPARE', 'ACTIF', 'REMPLACE', 'ECHEC')),
  cree_le timestamptz NOT NULL DEFAULT now(),
  maj_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deploiements_unicite UNIQUE (application_id, numero),
  -- Une version n'est ACTIVE que si sa chaîne a été vérifiée de bout en bout (APP-05).
  CONSTRAINT deploiements_chaine_verifiee CHECK (
    etat IN ('PREPARE', 'ECHEC') OR (sbom_sha256 IS NOT NULL AND analyse_vulnerabilites IS NOT NULL AND cle_signature IS NOT NULL)),
  -- Une migration ne se joue jamais sans la sauvegarde qui la précède (APP-06).
  CONSTRAINT deploiements_migration_apres_sauvegarde CHECK (migration_jouee IS NULL OR sauvegarde_id IS NOT NULL),
  CONSTRAINT deploiements_sans_secret CHECK (sans_secret(jsonb_build_array(image, source, analyse_vulnerabilites)))
);
-- Une seule version active par application, garantie par la base.
CREATE UNIQUE INDEX deploiements_un_actif ON deploiements (application_id) WHERE etat = 'ACTIF';
CREATE TRIGGER deploiements_creation BEFORE INSERT ON deploiements FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le', 'maj_le');
CREATE TRIGGER deploiements_identite BEFORE UPDATE ON deploiements FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER deploiements_logique BEFORE DELETE ON deploiements FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER deploiements_sans_vidage BEFORE TRUNCATE ON deploiements FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- APP-01 : registre des ressources créées hors de la base, inscrit AVANT la création (journal d'intention).
-- `retire_le` : la compensation marque ce qu'elle a retiré ; aucune ligne n'est supprimée.
CREATE TABLE ressources_application (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  application_id uuid NOT NULL REFERENCES applications (id),
  type text NOT NULL CHECK (type ~ '^[a-z_]{3,40}$'),
  reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 300),
  cree_le timestamptz NOT NULL DEFAULT now(),
  retire_le timestamptz,
  CONSTRAINT ressources_application_unicite UNIQUE (application_id, type, reference),
  CONSTRAINT ressources_application_sans_secret CHECK (sans_secret(jsonb_build_array(type, reference)))
);
CREATE TRIGGER ressources_application_creation BEFORE INSERT ON ressources_application FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER ressources_application_identite BEFORE UPDATE ON ressources_application FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER ressources_application_logique BEFORE DELETE ON ressources_application FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER ressources_application_sans_vidage BEFORE TRUNCATE ON ressources_application FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- Noms complets servis par une application : nom → espace, service, port. Un nom complet appartient à une seule
-- application (unicité de la base). La configuration de la passerelle (T2-05) et la liste des noms hébergés du
-- service de résolution (DNS-15) se lisent ici ; ce moteur ne configure aucune passerelle.
CREATE TABLE routes_application (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  application_id uuid NOT NULL REFERENCES applications (id),
  nom_complet text NOT NULL UNIQUE CHECK (nom_complet ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'),
  espace text NOT NULL CHECK (espace ~ '^t-[a-z0-9][a-z0-9-]{0,60}$'),
  service text NOT NULL CHECK (service ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
  port integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  actif boolean NOT NULL DEFAULT false,
  cree_le timestamptz NOT NULL DEFAULT now(),
  maj_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT routes_application_sans_secret CHECK (sans_secret(jsonb_build_array(nom_complet, espace, service)))
);
CREATE INDEX routes_application_app ON routes_application (application_id);
CREATE TRIGGER routes_application_creation BEFORE INSERT ON routes_application FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le', 'maj_le');
CREATE TRIGGER routes_application_identite BEFORE UPDATE ON routes_application FOR EACH ROW EXECUTE FUNCTION identite_immuable();

-- Les routes sont un état DÉRIVÉ (la compensation les retire) : elles se suppriment, contrairement au reste.
GRANT SELECT, INSERT, UPDATE ON applications, deploiements, ressources_application, routes_application TO souverain_app;
GRANT DELETE ON routes_application TO souverain_app;
