-- 0029 — durcissement du registre des passerelles (T2-05, corrections après vérification indépendante).
-- 0026 reste intacte (ENG-09) : tout passe ici.

-- E-14 §1 : plages d'amont refusées, IPv6 qui enveloppent une IPv4 comprises (::ffff:7f00:1 est 127.0.0.1).
-- Même règle que amontInterdit (apps/api/src/domaine/passerelles.ts) : IPv4 mappées (::ffff:0:0/96) et NAT64
-- (64:ff9b::/96) ramenées à l'IPv4 ; IPv4-compatibles (::/96, dont :: et ::1), 6to4 (2002::/16), ULA (fc00::/7),
-- liaison locale (fe80::/10) et multicast (ff00::/8) refusées en bloc ; IPv4 : 0/8, 127/8, 169.254/16, 224/3.
CREATE FUNCTION amont_autorise(amont text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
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
                  OR ip <<= 'fe80::/10'::inet OR ip <<= 'ff00::/8'::inet);
    END IF;
  END IF;
  RETURN NOT (ip <<= '0.0.0.0/8'::inet OR ip <<= '127.0.0.0/8'::inet OR ip <<= '169.254.0.0/16'::inet
              OR ip <<= '224.0.0.0/3'::inet);
EXCEPTION WHEN others THEN
  RETURN false;
END $$;

ALTER TABLE routes_passerelle
  ADD CONSTRAINT routes_passerelle_amont_autorise CHECK (amont_autorise(amont)) NOT VALID;
ALTER TABLE routes_passerelle VALIDATE CONSTRAINT routes_passerelle_amont_autorise;

-- SEC-10 : l'application ne remet pas en_ligne_le à zéro et ne baisse pas niveau_crs (ni ne renomme la route).
REVOKE UPDATE ON routes_passerelle FROM souverain_app;
GRANT UPDATE (amont, websocket, corps_max_octets, debit_par_minute, actif, version) ON routes_passerelle
  TO souverain_app;

-- Une révocation est définitive : revoquee_le ne repasse jamais à NULL et ne se modifie plus.
CREATE FUNCTION derogations_waf_revocation_definitive() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.revoquee_le IS NOT NULL AND NEW.revoquee_le IS DISTINCT FROM OLD.revoquee_le THEN
    RAISE EXCEPTION 'dérogation % : la révocation est définitive', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER derogations_waf_revocation BEFORE UPDATE ON derogations_waf
  FOR EACH ROW EXECUTE FUNCTION derogations_waf_revocation_definitive();

-- Approbation d'une dérogation (contracts/droits.yaml : derogation.approuver, super_administrateur, condition
-- approbation_distincte). Aucun module d'approbation n'existait en base : cette table enregistre l'approbation, et
-- la base refuse que demandeur et approbateur soient la même personne. Le droit lui-même (rôle
-- super_administrateur) est contrôlé par l'API avant l'insertion ; la colonne en garde la trace.
CREATE TABLE approbations_derogation (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  route_id uuid NOT NULL REFERENCES routes_passerelle (id),
  demandee_par text NOT NULL CHECK (length(demandee_par) BETWEEN 1 AND 200),
  approuvee_par text NOT NULL CHECK (length(approuvee_par) BETWEEN 1 AND 200),
  role_approbateur text NOT NULL CHECK (role_approbateur = 'super_administrateur'),
  approuvee_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT approbations_derogation_distincte CHECK (lower(btrim(demandee_par)) <> lower(btrim(approuvee_par))),
  CONSTRAINT approbations_derogation_sans_secret CHECK (sans_secret(jsonb_build_array(demandee_par, approuvee_par)))
);
GRANT SELECT, INSERT ON approbations_derogation TO souverain_app;

ALTER TABLE derogations_waf ADD COLUMN approbation_id uuid REFERENCES approbations_derogation (id);

-- Une dérogation n'entre qu'adossée à une approbation de la même route ; approuvee_par et approuvee_le sont
-- recopiés de l'approbation : le texte libre fourni par l'appelant n'est jamais cru.
CREATE FUNCTION derogations_waf_adossee() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a approbations_derogation%ROWTYPE;
BEGIN
  SELECT * INTO a FROM approbations_derogation WHERE id = NEW.approbation_id;
  IF NOT FOUND OR a.route_id <> NEW.route_id THEN
    RAISE EXCEPTION 'dérogation sans approbation enregistrée pour cette route' USING ERRCODE = 'check_violation';
  END IF;
  NEW.approuvee_par := a.approuvee_par;
  NEW.approuvee_le := a.approuvee_le;
  RETURN NEW;
END $$;
CREATE TRIGGER derogations_waf_adossee BEFORE INSERT ON derogations_waf
  FOR EACH ROW EXECUTE FUNCTION derogations_waf_adossee();
ALTER TABLE derogations_waf
  ADD CONSTRAINT derogations_waf_approuvee CHECK (approbation_id IS NOT NULL) NOT VALID;
ALTER TABLE derogations_waf VALIDATE CONSTRAINT derogations_waf_approuvee;
