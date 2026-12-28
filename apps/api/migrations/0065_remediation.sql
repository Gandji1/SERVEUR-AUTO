-- 0065 — T3-10 : remédiation automatique (AUT-08, AUT-09, AUT-12 ; erratum E-05 ; modèle M5), mise à l'échelle
-- (AUT-10) et tickets de maintenance préventive (AUT-11). Ajout seul.
-- Garanties tenues PAR LA BASE, en plus du code : tentatives <= 3, aucune suppression (trigger), au plus une action
-- en cours par ressource (index unique partiel = « un seul acteur par ressource »), journal des actions sans
-- secret. Les durées et seuils sont ceux du TDR §19.3 et de E-05 (contracts/src/remediation.ts).

CREATE TABLE remediation_ressources (
  ressource text PRIMARY KEY,
  region text NOT NULL,
  domaine text NOT NULL,
  etat text NOT NULL DEFAULT 'SAINE',
  tentatives integer NOT NULL DEFAULT 0,
  pause_jusqua timestamptz,
  maj_le timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE remediation_ressources ADD CONSTRAINT remediation_ressources_forme CHECK (
  etat IN ('SAINE', 'EN_PANNE', 'EN_REPARATION', 'ESCALADEE')
  AND tentatives BETWEEN 0 AND 3
  AND length(ressource) BETWEEN 1 AND 253 AND length(region) BETWEEN 1 AND 63 AND length(domaine) BETWEEN 1 AND 253
  AND (etat <> 'ESCALADEE' OR tentatives = 3)) NOT VALID;
ALTER TABLE remediation_ressources VALIDATE CONSTRAINT remediation_ressources_forme;

-- Pannes signalées (E-05 : domaines touchés en 10 min). Journal en ajout seul.
CREATE TABLE remediation_pannes (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  region text NOT NULL,
  domaine text NOT NULL,
  ressource text NOT NULL,
  domaine_en_panne boolean NOT NULL,
  signalee_le timestamptz NOT NULL
);
CREATE INDEX remediation_pannes_fenetre ON remediation_pannes (region, signalee_le);

-- TDR §12 « remediation_actions » : ressource, action autorisée, tentative, résultat, disjoncteur.
CREATE TABLE remediation_actions (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  famille text NOT NULL,
  ressource text NOT NULL,
  region text NOT NULL,
  domaine text NOT NULL,
  action text NOT NULL,
  tentative integer NOT NULL,
  acteur text NOT NULL,
  resultat text NOT NULL,
  motif text,
  disjoncteur_ouvert boolean NOT NULL DEFAULT false,
  debut timestamptz NOT NULL,
  bail_jusqua timestamptz,
  fin timestamptz
);
ALTER TABLE remediation_actions ADD CONSTRAINT remediation_actions_forme CHECK (
  famille IN ('remediation', 'echelle')
  AND (famille <> 'remediation' OR action IN ('redemarrer_instance', 'replacer_sur_autre_noeud', 'cordonner_noeud',
       'redemarrer_service_systeme', 'renouveler_certificat', 'relancer_tache'))
  AND resultat IN ('en_cours', 'reussie', 'echec', 'abandonnee')
  AND tentative BETWEEN 0 AND 3
  AND (resultat = 'en_cours') = (fin IS NULL)
  AND (resultat <> 'en_cours' OR bail_jusqua IS NOT NULL)) NOT VALID;
ALTER TABLE remediation_actions VALIDATE CONSTRAINT remediation_actions_forme;
-- AUT-09 / M5 : au plus un acteur par ressource, garanti par la base.
CREATE UNIQUE INDEX remediation_actions_un_acteur ON remediation_actions (ressource) WHERE resultat = 'en_cours';
CREATE INDEX remediation_actions_fenetre ON remediation_actions (region, debut);

-- Refus tracés (action hors liste, 2e acteur, tentative n+1, disjoncteur) : un refus n'est pas une action.
CREATE TABLE remediation_refus (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  ressource text NOT NULL,
  action text NOT NULL,
  acteur text NOT NULL,
  code text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]+$'),
  refuse_le timestamptz NOT NULL
);

-- Disjoncteur par région (E-05) : réarmement manuel seulement.
CREATE TABLE remediation_disjoncteur (
  region text PRIMARY KEY,
  etat text NOT NULL DEFAULT 'FERME' CHECK (etat IN ('FERME', 'OUVERT')),
  ouvert_le timestamptz,
  motif text,
  rearme_le timestamptz,
  rearme_par text,
  froid_jusqua timestamptz,
  CONSTRAINT remediation_disjoncteur_coherent CHECK ((etat = 'OUVERT') = (ouvert_le IS NOT NULL))
);

-- AUT-11 : ticket de maintenance ouvert par un remplacement préventif ; un seul par composant et échéance.
CREATE TABLE tickets_maintenance (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  composant text NOT NULL,
  cause text NOT NULL,
  date_limite timestamptz NOT NULL,
  piece_rechange text NOT NULL,
  procedure text NOT NULL,
  ouvert_le timestamptz NOT NULL,
  UNIQUE (composant, date_limite)
);
ALTER TABLE tickets_maintenance ADD CONSTRAINT tickets_maintenance_forme CHECK (
  length(composant) BETWEEN 1 AND 253 AND length(piece_rechange) BETWEEN 1 AND 253
  AND procedure ~ '^docs/' AND sans_secret(jsonb_build_array(composant, cause, piece_rechange, procedure))) NOT VALID;
ALTER TABLE tickets_maintenance VALIDATE CONSTRAINT tickets_maintenance_forme;

-- AUT-09 : aucune suppression, jamais (journaux et ressources).
CREATE TRIGGER remediation_ressources_logique BEFORE DELETE ON remediation_ressources FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER remediation_pannes_logique BEFORE DELETE ON remediation_pannes FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER remediation_actions_logique BEFORE DELETE ON remediation_actions FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER remediation_refus_logique BEFORE DELETE ON remediation_refus FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER remediation_disjoncteur_logique BEFORE DELETE ON remediation_disjoncteur FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER tickets_maintenance_logique BEFORE DELETE ON tickets_maintenance FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

GRANT SELECT, INSERT, UPDATE (region, domaine, etat, tentatives, pause_jusqua, maj_le) ON remediation_ressources TO souverain_app;
GRANT SELECT, INSERT ON remediation_pannes TO souverain_app;
GRANT SELECT, INSERT, UPDATE (resultat, motif, fin, bail_jusqua, disjoncteur_ouvert) ON remediation_actions TO souverain_app;
GRANT SELECT, INSERT ON remediation_refus TO souverain_app;
GRANT SELECT, INSERT, UPDATE (etat, ouvert_le, motif, rearme_le, rearme_par, froid_jusqua) ON remediation_disjoncteur TO souverain_app;
GRANT SELECT, INSERT ON tickets_maintenance TO souverain_app;
