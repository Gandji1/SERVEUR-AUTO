-- 0125 — P0-1 (docs/suivi/priorites-p0.md), ADM-06, ADM-11, ADM-12, ADM-13, ENG-09 : réglages de la plateforme modifiables
-- à chaud par le super-administrateur, sans redémarrage de l'API et sans arrêter un site hébergé. Tables nouvelles seulement.
-- • reglages_plateforme : UNE ligne par réglage MODIFIÉ (le réglage jamais modifié n'a pas de ligne : sa valeur est la valeur
--   par défaut du code). Agrégat « reglage » : chaque version a son événement dans la MÊME transaction (ADM-13,
--   exiger_evenement) ; la version part de 1 et croît de 1 (exiger_version) ; verrouillage optimiste côté API (If version).
-- • reglages_plateforme_historique : journal en AJOUT SEUL (ancienne valeur, nouvelle valeur, auteur, motif) ; UPDATE,
--   DELETE et TRUNCATE sont refusés par la base, même au propriétaire des tables. Un retour arrière ajoute une ligne : il
--   n'efface rien.
-- • Aucune clé, aucun jeton, aucun mot de passe n'a sa place ici : sans_secret (ADM-12) couvre chaque colonne de texte et JSON,
--   contraintes ajoutées NOT VALID puis validées (ENG-09). Les clés de réglage admises sont une liste fermée du CODE
--   (apps/api/src/domaine/reglages-plateforme.ts) ; la base borne seulement la forme de la clé.
-- • Horodatages en UTC (timestamptz), identifiants UUID v7 (ADM-11), search_path des fonctions épinglé (ADM-13).
CREATE TABLE reglages_plateforme (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  cle text NOT NULL UNIQUE CHECK (cle ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$' AND length(cle) <= 80),
  valeur jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  modifie_par text NOT NULL CHECK (length(modifie_par) BETWEEN 1 AND 200),
  cree_le timestamptz NOT NULL DEFAULT now(),
  modifie_le timestamptz NOT NULL DEFAULT now()
);
CREATE CONSTRAINT TRIGGER reglages_plateforme_evenement AFTER INSERT OR UPDATE ON reglages_plateforme
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_evenement('reglage');
CREATE TRIGGER reglages_plateforme_version BEFORE INSERT OR UPDATE ON reglages_plateforme
  FOR EACH ROW EXECUTE FUNCTION exiger_version();
CREATE TRIGGER reglages_plateforme_creation BEFORE INSERT ON reglages_plateforme
  FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le', 'modifie_le');
CREATE TRIGGER reglages_plateforme_identite BEFORE UPDATE ON reglages_plateforme
  FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER reglages_plateforme_logique BEFORE DELETE ON reglages_plateforme
  FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER reglages_plateforme_sans_vidage BEFORE TRUNCATE ON reglages_plateforme
  FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

CREATE TABLE reglages_plateforme_historique (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  reglage_id uuid NOT NULL REFERENCES reglages_plateforme (id),
  cle text NOT NULL CHECK (length(cle) <= 80),
  version integer NOT NULL CHECK (version >= 1),
  -- Nulle à la première modification : la valeur précédente est alors la valeur par défaut du code.
  ancienne_valeur jsonb,
  nouvelle_valeur jsonb NOT NULL,
  auteur text NOT NULL CHECK (length(auteur) BETWEEN 1 AND 200),
  motif text NOT NULL CHECK (length(motif) BETWEEN 3 AND 500),
  -- Version restaurée, quand l'entrée est un retour arrière.
  restaure_depuis integer CHECK (restaure_depuis IS NULL OR restaure_depuis >= 1),
  cree_le timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cle, version)
);
CREATE FUNCTION reglages_historique_ajout_seul() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'ADM-06 : l''historique des réglages est en ajout seul' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER reglages_historique_ajout_seul BEFORE UPDATE OR DELETE ON reglages_plateforme_historique
  FOR EACH ROW EXECUTE FUNCTION reglages_historique_ajout_seul();
CREATE TRIGGER reglages_historique_sans_vidage BEFORE TRUNCATE ON reglages_plateforme_historique
  FOR EACH STATEMENT EXECUTE FUNCTION reglages_historique_ajout_seul();
CREATE TRIGGER reglages_historique_creation BEFORE INSERT ON reglages_plateforme_historique
  FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');

ALTER TABLE reglages_plateforme ADD CONSTRAINT reglages_plateforme_sans_secret
  CHECK (sans_secret(jsonb_build_array(cle, valeur, modifie_par))) NOT VALID;
ALTER TABLE reglages_plateforme VALIDATE CONSTRAINT reglages_plateforme_sans_secret;
ALTER TABLE reglages_plateforme_historique ADD CONSTRAINT reglages_plateforme_historique_sans_secret
  CHECK (sans_secret(jsonb_build_array(cle, ancienne_valeur, nouvelle_valeur, auteur, motif))) NOT VALID;
ALTER TABLE reglages_plateforme_historique VALIDATE CONSTRAINT reglages_plateforme_historique_sans_secret;

GRANT SELECT, INSERT, UPDATE (valeur, version, modifie_par, modifie_le) ON reglages_plateforme TO souverain_app;
GRANT SELECT, INSERT ON reglages_plateforme_historique TO souverain_app;
