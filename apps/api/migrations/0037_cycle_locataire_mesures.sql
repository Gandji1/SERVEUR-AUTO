-- 0037 — cycle de vie du locataire et mesure de la consommation (T2-15 : ADM-08, ADM-09). Tables nouvelles
-- seulement (ENG-09).
--
-- ADM-08 : une suspension est un enregistrement DURABLE de ce qui a été suspendu et de l'état d'avant, pour que la
-- réactivation rétablisse EXACTEMENT cet état (ARRETEE reste ARRETEE, DESACTIVEE reste DESACTIVEE). Rien n'est
-- supprimé : ni application, ni route, ni donnée. Les colonnes *_le de suspensions_application tracent la
-- convergence de la grappe (arrêt des instances, remise en service) : elle est rejouable (INV-07).

CREATE TABLE suspensions_locataire (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  demandeur text NOT NULL CHECK (length(demandeur) BETWEEN 1 AND 200),
  motif text CHECK (motif IS NULL OR length(motif) BETWEEN 1 AND 500),
  cree_le timestamptz NOT NULL DEFAULT now(),
  reactivee_le timestamptz,
  CONSTRAINT suspensions_locataire_sans_secret CHECK (sans_secret(jsonb_build_array(demandeur, motif))),
  CONSTRAINT suspensions_locataire_ordre CHECK (reactivee_le IS NULL OR reactivee_le >= cree_le)
);
-- Une seule suspension ouverte par locataire.
CREATE UNIQUE INDEX suspensions_locataire_ouverte ON suspensions_locataire (organisation_id) WHERE reactivee_le IS NULL;
CREATE TRIGGER suspensions_locataire_creation BEFORE INSERT ON suspensions_locataire FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER suspensions_locataire_identite BEFORE UPDATE ON suspensions_locataire FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER suspensions_locataire_logique BEFORE DELETE ON suspensions_locataire FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER suspensions_locataire_sans_vidage BEFORE TRUNCATE ON suspensions_locataire FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

CREATE TABLE suspensions_application (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  suspension_id uuid NOT NULL REFERENCES suspensions_locataire (id),
  application_id uuid NOT NULL REFERENCES applications (id),
  -- État de l'application AVANT la suspension : seuls ceux que la machine « application » suspend.
  etat_avant text NOT NULL CHECK (etat_avant IN ('EN_SERVICE', 'DEGRADEE', 'ARRETEE', 'DESACTIVEE')),
  cree_le timestamptz NOT NULL DEFAULT now(),
  -- Convergence de la grappe : instances arrêtées / état rétabli / instances remises en service.
  arretee_le timestamptz,
  restauree_le timestamptz,
  redemarree_le timestamptz,
  CONSTRAINT suspensions_application_unicite UNIQUE (suspension_id, application_id),
  CONSTRAINT suspensions_application_sans_secret CHECK (sans_secret(to_jsonb(etat_avant)))
);
CREATE INDEX suspensions_application_application ON suspensions_application (application_id);
CREATE TRIGGER suspensions_application_creation BEFORE INSERT ON suspensions_application FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER suspensions_application_identite BEFORE UPDATE ON suspensions_application FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER suspensions_application_logique BEFORE DELETE ON suspensions_application FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER suspensions_application_sans_vidage BEFORE TRUNCATE ON suspensions_application FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

GRANT SELECT, INSERT ON suspensions_locataire, suspensions_application TO souverain_app;
GRANT UPDATE (reactivee_le) ON suspensions_locataire TO souverain_app;
GRANT UPDATE (arretee_le, restauree_le, redemarree_le) ON suspensions_application TO souverain_app;

-- ADM-09 : mesures de consommation, par locataire (et par application quand la source la distingue), en AJOUT SEUL.
-- Une ligne : une grandeur, une source, une période, une valeur, une unité. L'unicité rend la collecte rejouable
-- (INV-07) : recollecter la même période avec la même source ne double rien. FIN-02 lit ce registre (jamais un
-- calcul refait ailleurs, INV-05).
--  - memoire    : octets de mémoire de travail (working set), somme des pods, au instant de la fenêtre de mesure ;
--  - processeur : millicœurs consommés, somme des pods, moyenne de la fenêtre de mesure ;
--  - stockage   : octets d'objets confirmés (registre d'usage, DAT-12), à l'instant de la collecte ;
--  - trafic     : octets de corps de requête et de réponse servis par les passerelles sur la période.
CREATE TABLE mesures_consommation (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  -- Nom de l'application ; vide quand la mesure est au niveau du locataire seulement.
  application text NOT NULL DEFAULT '' CHECK (application = '' OR application ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'),
  grandeur text NOT NULL CHECK (grandeur IN ('memoire', 'processeur', 'stockage', 'trafic')),
  unite text NOT NULL CHECK (unite IN ('octet', 'millicoeur')),
  valeur bigint NOT NULL CHECK (valeur >= 0),
  periode_debut timestamptz NOT NULL,
  periode_fin timestamptz NOT NULL,
  -- Identifie la source lue (« metrics.k8s.io », « registre-usage », « journal-passerelle »…).
  source text NOT NULL CHECK (source ~ '^[a-z0-9][a-z0-9_.:/-]{0,79}$'),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mesures_periode CHECK (periode_fin >= periode_debut),
  CONSTRAINT mesures_unite CHECK ((grandeur = 'processeur') = (unite = 'millicoeur')),
  CONSTRAINT mesures_unicite UNIQUE (organisation_id, application, grandeur, source, periode_debut, periode_fin),
  CONSTRAINT mesures_sans_secret CHECK (sans_secret(jsonb_build_array(application, source)) AND sans_secret(detail))
);
CREATE INDEX mesures_consommation_periode ON mesures_consommation (organisation_id, grandeur, periode_fin);
CREATE TRIGGER mesures_consommation_creation BEFORE INSERT ON mesures_consommation FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER mesures_consommation_immuable BEFORE UPDATE ON mesures_consommation FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER mesures_consommation_logique BEFORE DELETE ON mesures_consommation FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER mesures_consommation_sans_vidage BEFORE TRUNCATE ON mesures_consommation FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

GRANT SELECT, INSERT ON mesures_consommation TO souverain_app;
