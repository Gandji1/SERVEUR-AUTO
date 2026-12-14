-- 0040 — approbation réelle des dérogations et horodatage par la base (T2-05 : SEC-10, PKI-07, PKI-08).
-- 0026 et 0029 restent intactes (ENG-09) : tout passe ici ; contraintes NOT VALID puis VALIDATE.
--
-- Défauts corrigés (seconde vérification indépendante) :
--  * une dérogation ne valait que par du texte libre : approbation antidatée, même approbation pour deux dérogations,
--    niveau et durée choisis par celui qui la demande, approbateur sans identité ;
--  * l'application posait elle-même en_ligne_le (blocage 1 pendant des décennies) et revoquee_le (au futur) ;
--  * des IPv6 qui enveloppent une IPv4 (::ffff:0:7f00:1, 64:ff9b:1::7f00:1) passaient encore (E-14).

-- Les approbations héritées de 0029 portaient des noms en texte libre : aucune ne peut être reconnue. Rien n'est
-- converti en silence ; au moindre reste, la migration s'arrête et l'exploitation les traite (alerte du MOA).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM approbations_derogation) THEN
    RAISE EXCEPTION '0040 : des approbations de dérogation existent sans identité authentifiée (texte libre) ; les révoquer et les purger avant de migrer'
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- 1. Routes : en_ligne_le posé par la base, jamais dans le futur ; niveau cible borné.
-- ---------------------------------------------------------------------------------------------------------------
-- Une valeur future héritée est ramenée à maintenant (le blocage de niveau 1 repart d'ici, J+14 ensuite).
UPDATE routes_passerelle SET en_ligne_le = now() WHERE en_ligne_le > now();

REVOKE INSERT ON routes_passerelle FROM souverain_app;
-- en_ligne_le, id et cree_le ne figurent pas : la base les pose (DEFAULT). niveau_crs non plus : le niveau visé reste
-- celui par défaut (2) ; en baisser l'effet est une dérogation, qui est approuvée.
GRANT INSERT (nom, region, amont, websocket, corps_max_octets, debit_par_minute, actif, version)
  ON routes_passerelle TO souverain_app;

-- Le niveau 1 bloque dès la mise en ligne pour tous les sites (E-10 §5) ; le niveau visé est celui des suivants.
ALTER TABLE routes_passerelle ADD CONSTRAINT routes_passerelle_niveau_cible CHECK (niveau_crs BETWEEN 2 AND 4) NOT VALID;
ALTER TABLE routes_passerelle VALIDATE CONSTRAINT routes_passerelle_niveau_cible;

CREATE FUNCTION routes_passerelle_en_ligne_passee() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.en_ligne_le > now() THEN
    RAISE EXCEPTION 'route % : la date de mise en ligne ne peut pas être dans le futur', NEW.nom
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER routes_passerelle_en_ligne BEFORE INSERT OR UPDATE OF en_ligne_le ON routes_passerelle
  FOR EACH ROW EXECUTE FUNCTION routes_passerelle_en_ligne_passee();

-- ---------------------------------------------------------------------------------------------------------------
-- 2. Amonts : E-14 — IPv4 « traduite » (::ffff:0:0:0/96) et NAT64 local (64:ff9b:1::/48) refusés en bloc ; ainsi que
--    Teredo (2001::/32), site-local déprécié (fec0::/10) et rejet (100::/64). Même règle que amontInterdit (TS).
-- ---------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION amont_autorise(amont text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  h text;
  ip inet;
BEGIN
  h := coalesce(substring(amont from '^\[([0-9a-f:]+)\]:[0-9]{1,5}$'),
                substring(amont from '^([0-9]{1,3}(?:\.[0-9]{1,3}){3}):[0-9]{1,5}$'));
  IF h IS NULL THEN RETURN false; END IF;
  ip := h::inet;
  IF family(ip) = 6 THEN
    IF ip <<= '::ffff:0:0/96'::inet THEN
      ip := '0.0.0.0'::inet + (ip - '::ffff:0:0'::inet);
    ELSIF ip <<= '64:ff9b::/96'::inet THEN
      ip := '0.0.0.0'::inet + (ip - '64:ff9b::'::inet);
    ELSE
      RETURN NOT (ip <<= '::/96'::inet OR ip <<= '2002::/16'::inet OR ip <<= 'fc00::/7'::inet
                  OR ip <<= 'fe80::/10'::inet OR ip <<= 'ff00::/8'::inet
                  OR ip <<= '::ffff:0:0:0/96'::inet OR ip <<= '64:ff9b:1::/48'::inet
                  OR ip <<= '2001::/32'::inet OR ip <<= 'fec0::/10'::inet OR ip <<= '100::/64'::inet);
    END IF;
  END IF;
  RETURN NOT (ip <<= '0.0.0.0/8'::inet OR ip <<= '127.0.0.0/8'::inet OR ip <<= '169.254.0.0/16'::inet
              OR ip <<= '224.0.0.0/3'::inet);
EXCEPTION WHEN others THEN
  RETURN false;
END $$;
ALTER TABLE routes_passerelle DROP CONSTRAINT routes_passerelle_amont_autorise;
ALTER TABLE routes_passerelle
  ADD CONSTRAINT routes_passerelle_amont_autorise CHECK (amont_autorise(amont)) NOT VALID;
ALTER TABLE routes_passerelle VALIDATE CONSTRAINT routes_passerelle_amont_autorise;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Révocation : elle prend effet à now() (jamais datée dans le futur ni ailleurs que par la base).
-- ---------------------------------------------------------------------------------------------------------------
CREATE FUNCTION derogations_waf_revocation_maintenant() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.revoquee_le IS DISTINCT FROM OLD.revoquee_le AND NEW.revoquee_le IS NOT NULL THEN
    IF NEW.revoquee_le > now() THEN
      RAISE EXCEPTION 'dérogation % : la révocation prend effet maintenant, elle ne peut pas être datée dans le futur', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.revoquee_le := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER derogations_waf_revocation_maintenant BEFORE UPDATE ON derogations_waf
  FOR EACH ROW EXECUTE FUNCTION derogations_waf_revocation_maintenant();

-- ---------------------------------------------------------------------------------------------------------------
-- 4. Approbation réelle (droits.yaml : derogation.approuver = super_administrateur, approbation_distincte).
--    Demande (niveau, durée, motif) par un compte de la plateforme ; approbation par un AUTRE compte, super_administrateur ;
--    la dérogation en reprend le niveau et la durée EXACTS, et n'existe que par la fonction approuver_derogation.
-- ---------------------------------------------------------------------------------------------------------------
-- Plafond de durée : propriété de configuration SANS valeur par défaut (aucune source du TDR ni des errata ne la fixe :
-- E-10 §5 parle d'une dérogation « datée » seulement). Tant que le MOA ne l'a pas posée (propriétaire des tables,
-- hors rôle applicatif), aucune dérogation ne peut être approuvée.
CREATE TABLE parametres_derogation (
  cle text PRIMARY KEY CHECK (cle = 'duree_max_secondes'),
  valeur bigint NOT NULL CHECK (valeur > 0),
  modifie_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT parametres_derogation_sans_secret CHECK (sans_secret(to_jsonb(cle)))
);

CREATE TABLE demandes_derogation (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  route_id uuid NOT NULL REFERENCES routes_passerelle (id),
  demandeur_id uuid NOT NULL REFERENCES utilisateurs (id),
  niveau_bloquant_max smallint NOT NULL CHECK (niveau_bloquant_max BETWEEN 1 AND 3),
  duree_secondes bigint NOT NULL CHECK (duree_secondes > 0),
  motif text NOT NULL CHECK (length(motif) BETWEEN 10 AND 500),
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT demandes_derogation_sans_secret CHECK (sans_secret(to_jsonb(motif)))
);
GRANT SELECT ON demandes_derogation TO souverain_app;
GRANT INSERT (route_id, demandeur_id, niveau_bloquant_max, duree_secondes, motif) ON demandes_derogation TO souverain_app;

-- Le demandeur est un compte actif de la plateforme (l'API y met l'identité authentifiée de la requête).
CREATE FUNCTION demandes_derogation_demandeur() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM utilisateurs WHERE id = NEW.demandeur_id AND realm = 'plateforme'
                  AND etat = 'ACTIF' AND supprime_le IS NULL) THEN
    RAISE EXCEPTION 'demande de dérogation : le demandeur n''est pas un compte actif de la plateforme'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER demandes_derogation_demandeur BEFORE INSERT ON demandes_derogation
  FOR EACH ROW EXECUTE FUNCTION demandes_derogation_demandeur();

ALTER TABLE approbations_derogation
  ADD COLUMN demande_id uuid UNIQUE REFERENCES demandes_derogation (id),
  ADD COLUMN demandeur_id uuid REFERENCES utilisateurs (id),
  ADD COLUMN approbateur_id uuid REFERENCES utilisateurs (id),
  ADD COLUMN niveau_bloquant_max smallint CHECK (niveau_bloquant_max BETWEEN 1 AND 3),
  ADD COLUMN duree_secondes bigint CHECK (duree_secondes > 0);
ALTER TABLE approbations_derogation ADD CONSTRAINT approbations_derogation_identifiee
  CHECK (demande_id IS NOT NULL AND demandeur_id IS NOT NULL AND approbateur_id IS NOT NULL
         AND niveau_bloquant_max IS NOT NULL AND duree_secondes IS NOT NULL
         AND approbateur_id <> demandeur_id) NOT VALID;
ALTER TABLE approbations_derogation VALIDATE CONSTRAINT approbations_derogation_identifiee;

-- Tout ce qui fait la valeur de l'approbation vient de la base : demande, identités, rôle, date (now()), plafond.
CREATE FUNCTION approbations_derogation_etablie() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  d demandes_derogation%ROWTYPE;
  demandeur text;
  approbateur text;
  plafond bigint;
BEGIN
  SELECT * INTO d FROM demandes_derogation WHERE id = NEW.demande_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approbation de dérogation : demande inconnue' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.approbateur_id IS NULL THEN
    RAISE EXCEPTION 'approbation de dérogation : approbateur absent' USING ERRCODE = 'check_violation';
  END IF;
  SELECT sujet_oidc INTO approbateur FROM utilisateurs
   WHERE id = NEW.approbateur_id AND realm = 'plateforme' AND etat = 'ACTIF' AND supprime_le IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approbation de dérogation : l''approbateur n''est pas un compte actif de la plateforme'
      USING ERRCODE = 'check_violation';
  END IF;
  -- contracts/droits.yaml : derogation.approuver n'est accordé qu'au rôle super_administrateur (un essai le recoupe).
  IF NOT EXISTS (SELECT 1 FROM appartenances WHERE utilisateur_id = NEW.approbateur_id
                  AND role = 'super_administrateur' AND supprime_le IS NULL) THEN
    RAISE EXCEPTION 'approbation de dérogation : le droit derogation.approuver (super_administrateur) manque'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.approbateur_id = d.demandeur_id THEN
    RAISE EXCEPTION 'approbation de dérogation : l''approbateur doit être distinct du demandeur'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT valeur INTO plafond FROM parametres_derogation WHERE cle = 'duree_max_secondes';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approbation de dérogation : plafond de durée non configuré (parametres_derogation)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF d.duree_secondes > plafond THEN
    RAISE EXCEPTION 'approbation de dérogation : durée de % s au-delà du plafond de % s', d.duree_secondes, plafond
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT sujet_oidc INTO demandeur FROM utilisateurs WHERE id = d.demandeur_id;
  NEW.route_id := d.route_id;
  NEW.demandeur_id := d.demandeur_id;
  NEW.niveau_bloquant_max := d.niveau_bloquant_max;
  NEW.duree_secondes := d.duree_secondes;
  NEW.demandee_par := demandeur;
  NEW.approuvee_par := approbateur;
  NEW.role_approbateur := 'super_administrateur';
  NEW.approuvee_le := now();
  RETURN NEW;
END $$;
CREATE TRIGGER approbations_derogation_etablie BEFORE INSERT ON approbations_derogation
  FOR EACH ROW EXECUTE FUNCTION approbations_derogation_etablie();

-- La dérogation reprend de l'approbation TOUT ce qui la qualifie : approbateur, date, niveau, fin (date + durée).
CREATE OR REPLACE FUNCTION derogations_waf_adossee() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a approbations_derogation%ROWTYPE;
BEGIN
  SELECT * INTO a FROM approbations_derogation WHERE id = NEW.approbation_id;
  IF NOT FOUND OR a.route_id <> NEW.route_id THEN
    RAISE EXCEPTION 'dérogation sans approbation enregistrée pour cette route' USING ERRCODE = 'check_violation';
  END IF;
  NEW.approuvee_par := a.approuvee_par;
  NEW.approuvee_le := a.approuvee_le;
  NEW.niveau_bloquant_max := a.niveau_bloquant_max;
  NEW.valable_jusqu := a.approuvee_le + make_interval(secs => a.duree_secondes);
  NEW.revoquee_le := NULL;
  RETURN NEW;
END $$;

-- Une approbation, une seule dérogation.
CREATE UNIQUE INDEX derogations_waf_une_par_approbation ON derogations_waf (approbation_id);
ALTER TABLE derogations_waf ADD CONSTRAINT derogations_waf_une_par_approbation
  UNIQUE USING INDEX derogations_waf_une_par_approbation;

REVOKE INSERT ON approbations_derogation FROM souverain_app;
REVOKE INSERT ON derogations_waf FROM souverain_app;

-- Seule voie d'entrée du rôle applicatif : l'approbation d'une demande par un autre compte. Elle crée l'approbation
-- (les déclencheurs ci-dessus la qualifient) puis la dérogation qui en découle, en une seule transaction.
CREATE FUNCTION approuver_derogation(p_demande uuid, p_approbateur uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  d demandes_derogation%ROWTYPE;
  a uuid;
  r uuid;
BEGIN
  SELECT * INTO d FROM demandes_derogation WHERE id = p_demande FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approbation de dérogation : demande inconnue' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO approbations_derogation (demande_id, approbateur_id, route_id, demandee_par, approuvee_par,
                                       role_approbateur)
    VALUES (d.id, p_approbateur, d.route_id, 'a-poser', 'a-poser', 'super_administrateur')
    RETURNING id INTO a;
  INSERT INTO derogations_waf (route_id, niveau_bloquant_max, motif, approuvee_par, approuvee_le, valable_jusqu,
                               approbation_id)
    VALUES (d.route_id, d.niveau_bloquant_max, d.motif, 'a-poser', now(), now() + interval '1 second', a)
    RETURNING id INTO r;
  RETURN r;
END $$;
REVOKE ALL ON FUNCTION approuver_derogation(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION approuver_derogation(uuid, uuid) TO souverain_app;
