-- 0115 — APP-06, BAK-02, INV-07 : un déploiement est une PAIRE (version du code, version du schéma de base) enregistrée
-- ensemble (décision de l'utilisateur du 2026-12-29, à signer par le MOA : « les deux sont liés systématiquement »).
-- Table nouvelle seulement (ENG-09). `application_id` désigne une application de locataire OU, pour les composants de la
-- plateforme (API, panneau), la ligne NULL avec `composant` renseigné : la même mécanique sert aux deux (domaine/paire-code-base.ts).
CREATE TABLE paires_deploiement (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid REFERENCES organisations (id),
  application_id uuid REFERENCES applications (id),
  composant text CHECK (composant IS NULL OR composant ~ '^[a-z][a-z0-9-]{1,62}$'),
  numero integer NOT NULL CHECK (numero >= 1),
  -- Numéro du déploiement (table deploiements) qui porte cette version du code ; NULL pour un changement de base seul.
  deploiement_numero integer CHECK (deploiement_numero IS NULL OR deploiement_numero >= 1),
  -- Version du code : empreinte de l'image (« sha256:… ») ou de l'archive du site.
  version_code text NOT NULL CHECK (version_code ~ '^sha256:[0-9a-f]{64}$'),
  -- Version du schéma de base : dernière migration jouée, ou empreinte de l'export importé ; « aucune » si le code n'a pas de base.
  version_schema text NOT NULL CHECK (length(version_schema) BETWEEN 1 AND 200),
  depot_code_id uuid REFERENCES depots_sources (id),
  depot_base_id uuid REFERENCES depots_sources (id),
  sauvegarde_id uuid,
  -- PREPAREE : enregistrée avant toute action ; MIGREE : base au schéma voulu ; ACTIVE : en service, sonde passée ;
  -- REMPLACEE : une paire plus récente est en service ; ECHEC : refusée, retour arrière fait ; RETOUR_EN_COURS : retour
  -- arrière commencé (rejouable).
  etat text NOT NULL DEFAULT 'PREPAREE' CHECK (etat IN ('PREPAREE', 'MIGREE', 'ACTIVE', 'REMPLACEE', 'ECHEC', 'RETOUR_EN_COURS')),
  echec_code text CHECK (echec_code IS NULL OR echec_code ~ '^[A-Z][A-Z0-9_]{1,60}$'),
  cree_le timestamptz NOT NULL DEFAULT now(),
  maj_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT paires_cible CHECK ((application_id IS NOT NULL) <> (composant IS NOT NULL)),
  CONSTRAINT paires_echec_coherent CHECK ((etat = 'ECHEC') = (echec_code IS NOT NULL) OR etat = 'RETOUR_EN_COURS')
);
CREATE UNIQUE INDEX paires_application_numero ON paires_deploiement (application_id, numero) WHERE application_id IS NOT NULL;
CREATE UNIQUE INDEX paires_composant_numero ON paires_deploiement (composant, numero) WHERE composant IS NOT NULL;
-- Une seule paire en service par cible : une base orpheline d'un code (ou l'inverse) ne peut pas être « active » deux fois.
CREATE UNIQUE INDEX paires_une_active_application ON paires_deploiement (application_id) WHERE etat = 'ACTIVE' AND application_id IS NOT NULL;
CREATE UNIQUE INDEX paires_une_active_composant ON paires_deploiement (composant) WHERE etat = 'ACTIVE' AND composant IS NOT NULL;
GRANT SELECT, INSERT (organisation_id, application_id, composant, numero, deploiement_numero, version_code, version_schema, depot_code_id,
  depot_base_id, sauvegarde_id) ON paires_deploiement TO souverain_app;
GRANT UPDATE (version_schema, depot_base_id, sauvegarde_id, etat, echec_code, maj_le) ON paires_deploiement TO souverain_app;

ALTER TABLE paires_deploiement ADD CONSTRAINT paires_deploiement_sans_secret
  CHECK (sans_secret(jsonb_build_array(composant, version_code, version_schema, etat, echec_code))) NOT VALID;
ALTER TABLE paires_deploiement VALIDATE CONSTRAINT paires_deploiement_sans_secret;
