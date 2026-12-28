-- 0070 — INF-10, AUT-06 (T3-07) : délestage sous seuil d'énergie et démarrage étalé. Tables nouvelles seulement (ENG-09).
-- Rien ici ne supprime de donnée : un arrêt de service est enregistré, jamais une suppression. Le journal est en ajout seul.
-- Les valeurs de configuration (seuils, hystérésis, délai) n'ont AUCUNE valeur par défaut : elles viennent du MOA/de
-- l'exploitation (TDR §17.1 donne 40 % et 20 % pour les alertes ; les autres valeurs sont une décision en attente).

-- Configuration unique (une ligne) : seuils en pourcentage de charge de batterie, hystérésis de reprise, délai d'étalement.
CREATE TABLE delestage_configuration (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- INF-10 : sous ce seuil, les charges non prioritaires (transcodage) sont réduites.
  seuil_reduction_pourcent numeric(5, 2) NOT NULL CHECK (seuil_reduction_pourcent > 0 AND seuil_reduction_pourcent <= 100),
  -- Sous ce seuil, arrêt ordonné des services (alerte critique BatterieSous20).
  seuil_arret_pourcent numeric(5, 2) NOT NULL CHECK (seuil_arret_pourcent > 0 AND seuil_arret_pourcent <= 100),
  -- Marge au-dessus d'un seuil avant toute reprise (évite les va-et-vient autour du seuil).
  hysteresis_pourcent numeric(5, 2) NOT NULL CHECK (hysteresis_pourcent >= 0 AND hysteresis_pourcent < 100),
  -- AUT-06 : délai entre deux démarrages (appel de courant).
  delai_demarrage_secondes integer NOT NULL CHECK (delai_demarrage_secondes BETWEEN 1 AND 3600),
  modifie_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT delestage_seuils_ordonnes CHECK (seuil_arret_pourcent < seuil_reduction_pourcent)
);

-- Ordre d'arrêt explicite : rang 1 = premier arrêté ; la reprise se fait dans l'ordre inverse. La cohérence (palier,
-- classe, dépendances, essentiels en dernier) est contrôlée par le domaine avant tout arrêt et par le moteur à chaque tour.
CREATE TABLE delestage_ordre (
  service text PRIMARY KEY CHECK (service ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  categorie text NOT NULL CHECK (categorie IN ('charge_non_prioritaire', 'application', 'passerelle', 'plan_controle', 'donnees', 'amorcage')),
  classe text CHECK (classe IS NULL OR classe IN ('statique', 'bronze', 'argent', 'or')),
  prioritaire boolean NOT NULL,
  rang integer NOT NULL UNIQUE CHECK (rang > 0),
  noeud text NOT NULL CHECK (noeud ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  -- Services dont celui-ci dépend : ils sont arrêtés APRÈS lui et redémarrés AVANT lui.
  depend_de text[] NOT NULL DEFAULT '{}',
  CONSTRAINT delestage_ordre_classe_application CHECK ((categorie = 'application') = (classe IS NOT NULL)),
  CONSTRAINT delestage_ordre_essentiel_prioritaire CHECK (categorie NOT IN ('plan_controle', 'donnees', 'amorcage') OR prioritaire),
  CONSTRAINT delestage_ordre_charge_non_prioritaire CHECK (categorie <> 'charge_non_prioritaire' OR NOT prioritaire)
);

-- Services arrêtés par le délestage (de quoi les rétablir) : ligne ajoutée à l'arrêt, `retabli_le` posé à la reprise.
CREATE TABLE delestage_arrets (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  service text NOT NULL REFERENCES delestage_ordre (service),
  niveau smallint NOT NULL CHECK (niveau IN (1, 2)),
  charge_pourcent numeric(5, 2) NOT NULL CHECK (charge_pourcent BETWEEN 0 AND 100),
  arrete_le timestamptz NOT NULL DEFAULT now(),
  retabli_le timestamptz,
  CONSTRAINT delestage_arrets_retabli_apres CHECK (retabli_le IS NULL OR retabli_le >= arrete_le)
);
CREATE UNIQUE INDEX delestage_arrets_un_ouvert ON delestage_arrets (service) WHERE retabli_le IS NULL;

CREATE FUNCTION delestage_arrets_transition() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.service IS DISTINCT FROM OLD.service OR NEW.niveau IS DISTINCT FROM OLD.niveau
     OR NEW.charge_pourcent IS DISTINCT FROM OLD.charge_pourcent OR NEW.arrete_le IS DISTINCT FROM OLD.arrete_le THEN
    RAISE EXCEPTION 'INF-10 : un arrêt enregistré est immuable' USING ERRCODE = '42501';
  END IF;
  IF OLD.retabli_le IS NULL AND NEW.retabli_le IS NOT NULL THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'INF-10 : un arrêt ne se rétablit qu''une fois' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER delestage_arrets_transition BEFORE UPDATE ON delestage_arrets FOR EACH ROW EXECUTE FUNCTION delestage_arrets_transition();
CREATE TRIGGER delestage_arrets_logique BEFORE DELETE ON delestage_arrets FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER delestage_arrets_sans_vidage BEFORE TRUNCATE ON delestage_arrets FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- Journal d'audit : ajout seul.
CREATE TABLE delestage_journal (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  horodatage timestamptz NOT NULL DEFAULT now(),
  evenement text NOT NULL CHECK (evenement IN (
    'ARRET', 'ARRET_ECHEC', 'REPRISE', 'REPRISE_DIFFEREE', 'REPRISE_ECHEC', 'CHARGE_ILLISIBLE', 'ORDRE_REFUSE', 'ETALEMENT')),
  service text,
  charge_pourcent numeric(5, 2) CHECK (charge_pourcent IS NULL OR charge_pourcent BETWEEN 0 AND 100),
  niveau smallint CHECK (niveau IS NULL OR niveau IN (0, 1, 2)),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  CONSTRAINT delestage_journal_sans_secret CHECK (sans_secret(jsonb_build_array(service, detail)))
);
CREATE INDEX delestage_journal_temps ON delestage_journal (horodatage, id);
CREATE TRIGGER delestage_journal_immuable BEFORE UPDATE ON delestage_journal FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER delestage_journal_logique BEFORE DELETE ON delestage_journal FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER delestage_journal_sans_vidage BEFORE TRUNCATE ON delestage_journal FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- Le pool applicatif (le moteur) lit la configuration et l'ordre ; ils sont posés par l'exploitation (propriétaire des tables).
GRANT SELECT ON delestage_configuration, delestage_ordre TO souverain_app;
GRANT SELECT, INSERT (service, niveau, charge_pourcent) ON delestage_arrets TO souverain_app;
GRANT UPDATE (retabli_le) ON delestage_arrets TO souverain_app;
GRANT SELECT, INSERT (evenement, service, charge_pourcent, niveau, detail) ON delestage_journal TO souverain_app;
