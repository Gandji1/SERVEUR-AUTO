-- T2-01 / T2-02 — durcissement du registre après vérification indépendante (2026-12-04).
--
-- 1. ADM-12 : l'empreinte de la configuration des extensions porte le contrôle de secret.
-- 2. CLU-02 : la région locale n'est plus un réglage de SESSION (que l'application pouvait poser elle-même,
--    avec « mere » par défaut, donc ouvert) : elle est déduite de `cluster_name`, réglage du serveur qu'aucune
--    session ne peut changer, par une table que seul le propriétaire écrit. Instance non inscrite : écriture
--    refusée (échec fermé). Les tables du registre qui n'étaient pas protégées le deviennent. La promotion
--    d'une région est un acte journalisé du propriétaire.
-- 3. Le déclencheur de région rendait NEW pour une suppression : en PostgreSQL, un déclencheur BEFORE qui
--    rend NULL annule la ligne SANS erreur — tout DELETE d'enregistrement DNS était silencieusement ignoré.
-- 4. DNS-09, E-14, E-21 : A/AAAA bornés aux plages déclarées du MOA, jamais vers une plage réservée
--    (RFC 6890) ni à l'apex (géré par la plateforme) ; AAAA validé ; étiquettes « _ » réservées au TXT,
--    `_acme-challenge` réservé à la plateforme ; CNAME dans l'écosystème et dans la même organisation ;
--    boucles de toute longueur ; écritures sérialisées.

ALTER TABLE configuration_extensions
  ADD CONSTRAINT configuration_extensions_empreinte_sans_secret CHECK (sans_secret(to_jsonb(empreinte))) NOT VALID;
ALTER TABLE configuration_extensions VALIDATE CONSTRAINT configuration_extensions_empreinte_sans_secret;

-- ── CLU-02 ───────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE grappes_region (
  grappe text PRIMARY KEY CHECK (grappe ~ '^[a-z0-9-]{1,63}$'),
  region text NOT NULL CHECK (region ~ '^[a-z0-9-]{1,63}$'),
  inscrite_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT grappes_region_sans_secret CHECK (sans_secret(jsonb_build_array(grappe, region)))
);

CREATE TABLE journal_region (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  region_avant text NOT NULL,
  region_apres text NOT NULL,
  motif text NOT NULL CHECK (length(motif) BETWEEN 10 AND 500),
  auteur text NOT NULL DEFAULT current_user,
  date timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT journal_region_sans_secret CHECK (sans_secret(jsonb_build_array(region_avant, region_apres, motif, auteur)))
);

-- `cluster_name` est un réglage du serveur (contexte postmaster) : aucune session ne peut le modifier.
CREATE OR REPLACE FUNCTION region_locale() RETURNS text LANGUAGE sql STABLE
  SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT region FROM grappes_region WHERE grappe = current_setting('cluster_name')
$$;

CREATE OR REPLACE FUNCTION registre_en_ecriture() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  mere text;
  ici text;
BEGIN
  SELECT region_ecriture INTO mere FROM registre_region;
  ici := region_locale();
  IF ici IS NULL OR ici IS DISTINCT FROM mere THEN
    RAISE EXCEPTION 'registre en lecture seule hors de la région d''écriture (%), région locale %', mere,
      coalesce(ici, 'non inscrite (grappe ' || current_setting('cluster_name') || ')')
      USING ERRCODE = 'read_only_sql_transaction';
  END IF;
  -- Une suppression doit rendre OLD : rendre NEW (NULL) l'annulerait sans erreur.
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER extensions_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON extensions
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();
CREATE TRIGGER parametres_registre_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON parametres_registre
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();
CREATE TRIGGER quotas_registre_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON quotas_registre
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();
CREATE TRIGGER configuration_extensions_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON configuration_extensions
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();

-- Promotion manuelle (CLU-02) : acte du propriétaire, motivé et journalisé ; l'application n'y a pas accès.
-- L'ancienne région doit être isolée AVANT (procédure : infra/grappe/registre-region.md).
CREATE OR REPLACE FUNCTION promouvoir_region_ecriture(nouvelle text, motif text) RETURNS void LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  avant text;
BEGIN
  SELECT region_ecriture INTO avant FROM registre_region FOR UPDATE;
  UPDATE registre_region SET region_ecriture = nouvelle, modifie_le = now();
  INSERT INTO journal_region (region_avant, region_apres, motif) VALUES (avant, nouvelle, motif);
END;
$$;
REVOKE ALL ON FUNCTION promouvoir_region_ecriture(text, text) FROM PUBLIC;
GRANT SELECT ON grappes_region, journal_region TO souverain_app;

-- ── DNS-09, E-14 ─────────────────────────────────────────────────────────────────────────────────────────
-- Plages réservées (RFC 6890 et suivantes) : jamais la cible d'un enregistrement. Les plages internes de la
-- plateforme (grappe, gestion, stockage : 10.X.0.0/16) y sont comprises.
CREATE TABLE plages_reservees (
  plage cidr PRIMARY KEY,
  source text NOT NULL CHECK (source ~ '^RFC [0-9]{3,4}$'),
  CONSTRAINT plages_reservees_sans_secret CHECK (sans_secret(to_jsonb(source)))
);
INSERT INTO plages_reservees (plage, source) VALUES
  ('0.0.0.0/8', 'RFC 6890'), ('10.0.0.0/8', 'RFC 1918'), ('100.64.0.0/10', 'RFC 6598'),
  ('127.0.0.0/8', 'RFC 6890'), ('169.254.0.0/16', 'RFC 3927'), ('172.16.0.0/12', 'RFC 1918'),
  ('192.0.0.0/24', 'RFC 6890'), ('192.0.2.0/24', 'RFC 5737'), ('192.88.99.0/24', 'RFC 7526'),
  ('192.168.0.0/16', 'RFC 1918'), ('198.18.0.0/15', 'RFC 2544'), ('198.51.100.0/24', 'RFC 5737'),
  ('203.0.113.0/24', 'RFC 5737'), ('224.0.0.0/4', 'RFC 5771'), ('240.0.0.0/4', 'RFC 1112'),
  ('::/128', 'RFC 4291'), ('::1/128', 'RFC 4291'), ('::ffff:0:0/96', 'RFC 4291'), ('64:ff9b::/96', 'RFC 6052'),
  ('64:ff9b:1::/48', 'RFC 8215'), ('100::/64', 'RFC 6666'), ('2001::/23', 'RFC 2928'), ('2001:db8::/32', 'RFC 3849'),
  ('2002::/16', 'RFC 3056'), ('fc00::/7', 'RFC 4193'), ('fe80::/10', 'RFC 4291'), ('ff00::/8', 'RFC 4291');

-- Plages publiques déclarées du MOA (table administrée, D17) : seules cibles admises d'un A/AAAA libre.
CREATE TABLE plages_moa (
  plage cidr PRIMARY KEY,
  motif text NOT NULL CHECK (length(motif) BETWEEN 3 AND 200),
  declaree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plages_moa_sans_secret CHECK (sans_secret(to_jsonb(motif)))
);
GRANT SELECT ON plages_reservees, plages_moa TO souverain_app;

CREATE OR REPLACE FUNCTION adresse_admise(a inet) RETURNS boolean LANGUAGE sql STABLE
  SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT NOT EXISTS (SELECT 1 FROM plages_reservees r WHERE a <<= r.plage)
     AND EXISTS (SELECT 1 FROM plages_moa m WHERE a <<= m.plage)
$$;

CREATE OR REPLACE FUNCTION controler_enregistrement() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  autres integer;
  quota integer;
  fqdn text;
  titulaire uuid;
  cible text;
  courant text;
  adresse inet;
BEGIN
  -- Écritures sérialisées (E-21 §4) : les contrôles qui portent sur plusieurs lignes ne sont sûrs que si deux
  -- écritures concurrentes ne se croisent pas. Verrou par nom, et un verrou commun pour les CNAME (boucles
  -- entre noms).
  PERFORM pg_advisory_xact_lock(7260014, hashtext(NEW.nom_id::text));
  IF NEW.type = 'CNAME' THEN
    PERFORM pg_advisory_xact_lock(7260014, 0);
  END IF;

  SELECT CASE WHEN NEW.sous_domaine = '' THEN n.etiquette || '.' || x.nom
              ELSE NEW.sous_domaine || '.' || n.etiquette || '.' || x.nom END, n.titulaire_id
    INTO fqdn, titulaire
    FROM noms n JOIN extensions x ON x.id = n.extension_id WHERE n.id = NEW.nom_id;

  -- E-21 : « _étiquette » réservée au TXT ; `_acme-challenge` réservé à la plateforme (E-18).
  IF NEW.sous_domaine ~ '(^|\.)_acme-challenge(\.|$)' THEN
    RAISE EXCEPTION '_acme-challenge est réservé à la plateforme' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.sous_domaine ~ '(^|\.)_' AND NEW.type <> 'TXT' THEN
    RAISE EXCEPTION 'une étiquette « _ » n''est admise que pour un TXT' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.sous_domaine ~ '(^|\.)_' AND NEW.sous_domaine !~ '^(_[a-z0-9-]{1,62}\.)*_[a-z0-9-]{1,62}(\.[a-z0-9-]+)*$' THEN
    RAISE EXCEPTION 'étiquette « _ » invalide' USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  -- E-14 : l'apex est géré par la plateforme ; un A/AAAA libre ne vise qu'une plage déclarée du MOA.
  IF NEW.type IN ('A', 'AAAA') THEN
    IF NEW.sous_domaine = '' THEN
      RAISE EXCEPTION 'l''adresse de l''apex est gérée par la plateforme (E-14)'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    BEGIN
      adresse := NEW.valeur::inet;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'adresse invalide : %', NEW.valeur USING ERRCODE = 'integrity_constraint_violation';
    END;
    -- Parenthèses obligatoires : sans elles, PL/pgSQL prend le THEN du CASE pour celui du IF.
    IF (family(adresse) <> (CASE NEW.type WHEN 'A' THEN 4 ELSE 6 END))
       OR (masklen(adresse) <> (CASE NEW.type WHEN 'A' THEN 32 ELSE 128 END)) THEN
      RAISE EXCEPTION 'adresse invalide pour %: %', NEW.type, NEW.valeur USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT adresse_admise(adresse) THEN
      RAISE EXCEPTION 'adresse hors des plages déclarées du MOA ou réservée : %', NEW.valeur
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  IF NEW.type = 'CNAME' THEN
    SELECT count(*) INTO autres FROM enregistrements_dns e
      WHERE e.nom_id = NEW.nom_id AND e.sous_domaine = NEW.sous_domaine AND e.id <> NEW.id;
    IF autres > 0 THEN
      RAISE EXCEPTION 'CNAME exclusif : % porte déjà % enregistrement(s)', NEW.sous_domaine, autres
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- E-14 §3 : cible dans l'écosystème ET dans la même organisation.
    cible := lower(rtrim(NEW.valeur, '.'));
    IF NOT EXISTS (
      SELECT 1 FROM noms n2 JOIN extensions x2 ON x2.id = n2.extension_id AND x2.etat = 'ACTIVE'
       WHERE n2.titulaire_id = titulaire
         AND (cible = n2.etiquette || '.' || x2.nom OR cible LIKE '%.' || n2.etiquette || '.' || x2.nom)) THEN
      RAISE EXCEPTION 'CNAME hors de l''écosystème ou d''une autre organisation : %', NEW.valeur
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- Boucles de toute longueur : la chaîne des CNAME suivie depuis la cible ne revient jamais au nom écrit.
    courant := cible;
    FOR i IN 1..32 LOOP
      IF courant = fqdn THEN
        RAISE EXCEPTION 'boucle : % revient à lui-même', fqdn USING ERRCODE = 'integrity_constraint_violation';
      END IF;
      SELECT lower(rtrim(e.valeur, '.')) INTO courant FROM enregistrements_dns e
        JOIN noms n3 ON n3.id = e.nom_id JOIN extensions x3 ON x3.id = n3.extension_id
       WHERE e.type = 'CNAME' AND e.id <> NEW.id
         AND courant = CASE WHEN e.sous_domaine = '' THEN n3.etiquette || '.' || x3.nom
                            ELSE e.sous_domaine || '.' || n3.etiquette || '.' || x3.nom END;
      EXIT WHEN NOT FOUND;
      IF i = 32 THEN
        RAISE EXCEPTION 'chaîne de CNAME trop longue depuis %', fqdn USING ERRCODE = 'integrity_constraint_violation';
      END IF;
    END LOOP;
  ELSE
    SELECT count(*) INTO autres FROM enregistrements_dns e
      WHERE e.nom_id = NEW.nom_id AND e.sous_domaine = NEW.sous_domaine AND e.type = 'CNAME' AND e.id <> NEW.id;
    IF autres > 0 THEN
      RAISE EXCEPTION 'un CNAME existe déjà sur %, aucun autre enregistrement n''y est admis', NEW.sous_domaine
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  IF NEW.type = 'MX' AND rtrim(NEW.valeur, '.') = fqdn THEN
    RAISE EXCEPTION 'boucle : % se désigne lui-même', fqdn USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  SELECT valeur INTO quota FROM quotas_registre WHERE cle = 'sous_domaines';
  SELECT count(DISTINCT e.sous_domaine) INTO autres FROM enregistrements_dns e
    WHERE e.nom_id = NEW.nom_id AND e.sous_domaine <> NEW.sous_domaine;
  IF autres + 1 > quota THEN
    RAISE EXCEPTION 'quota de sous-domaines atteint (%)', quota USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- Le déclencheur `enr_controles` (AFTER, migration 0013) appelle désormais cette fonction. AFTER reste sûr :
-- le verrou est pris dans le déclencheur et tenu jusqu'à la validation ; une écriture concurrente attend, puis
-- ses requêtes (nouvel instantané à chaque requête en READ COMMITTED) voient la ligne validée.
