-- 0021 — T2-01 / T2-02 : durcissement du registre après vérification indépendante.
--
-- 1. CLU-02 : la région locale n'est plus un réglage de SESSION (que l'application pouvait poser elle-même,
--    avec « mere » par défaut, donc ouvert) : elle est déduite de `cluster_name`, réglage du serveur qu'aucune
--    session ne peut changer, par une table que seul le propriétaire écrit. Instance non inscrite : écriture
--    refusée (échec fermé). Les tables du registre qui n'étaient pas protégées le deviennent. La promotion
--    d'une région est un acte journalisé du propriétaire.
-- 2. Le déclencheur de région rendait NEW pour une suppression : en PostgreSQL, un déclencheur BEFORE qui
--    rend NULL annule la ligne SANS erreur — tout DELETE d'enregistrement DNS était silencieusement ignoré.
-- 3. E-14 §2 : l'apex est géré par la plateforme (aucun A/AAAA de titulaire) ; A/AAAA de forme valide.
--    Les plages admises restent contrôlées par l'application (noms.ts, une seule source : la configuration).
--    E-14 §3 : CNAME dans l'écosystème ET dans la même organisation. E-21 / E-18 : étiquettes « _ » réservées
--    au TXT, `_acme-challenge` réservé à la plateforme. E-21 §4 : écritures sérialisées par verrou.
--    Boucles de toute longueur : parcours de 0020 (clause CYCLE) conservé.
-- Les migrations 0012, 0013 et 0020 ne sont pas modifiées (migrations commitées).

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

-- ── DNS-09, E-14, E-21 ───────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION controler_enregistrement() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  autres integer;
  quota integer;
  fqdn text;
  titulaire uuid;
  v_cible text;
  adresse inet;
BEGIN
  -- Les contrôles portent sur le CONTENU écrit. Une mise à jour qui ne le change pas (désactivation d'un CNAME
  -- par E-15, version) n'est pas une nouvelle écriture : la rejouer refuserait justement la désactivation d'un
  -- CNAME dont la cible vient de changer de détenteur.
  IF TG_OP = 'UPDATE' AND (NEW.nom_id, NEW.sous_domaine, NEW.type, NEW.valeur, NEW.priorite, NEW.ttl)
     IS NOT DISTINCT FROM (OLD.nom_id, OLD.sous_domaine, OLD.type, OLD.valeur, OLD.priorite, OLD.ttl) THEN
    RETURN NEW;
  END IF;
  -- Écritures sérialisées (E-21 §4) : les contrôles qui portent sur plusieurs lignes ne sont sûrs que si deux
  -- écritures concurrentes ne se croisent pas. Verrou par nom, et un verrou commun pour les CNAME (boucles
  -- entre noms).
  PERFORM pg_advisory_xact_lock(7260021, hashtext(NEW.nom_id::text));
  IF NEW.type = 'CNAME' THEN
    PERFORM pg_advisory_xact_lock(7260021, 0);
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

  -- E-14 §2 : l'apex est géré par la plateforme ; un A/AAAA est une adresse unique de la bonne famille.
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
  END IF;

  -- Exclusivité du CNAME : seul sur son sous-domaine, dans les deux sens.
  IF NEW.type = 'CNAME' THEN
    SELECT count(*) INTO autres FROM enregistrements_dns e
      WHERE e.nom_id = NEW.nom_id AND e.sous_domaine = NEW.sous_domaine AND e.id <> NEW.id;
    IF autres > 0 THEN
      RAISE EXCEPTION 'CNAME exclusif : % porte déjà % enregistrement(s)', NEW.sous_domaine, autres
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- E-14 §3 : cible dans l'écosystème ET dans la même organisation.
    v_cible := lower(rtrim(NEW.valeur, '.'));
    IF NOT EXISTS (
      SELECT 1 FROM noms n2 JOIN extensions x2 ON x2.id = n2.extension_id AND x2.etat = 'ACTIVE'
       WHERE n2.titulaire_id = titulaire
         AND (v_cible = n2.etiquette || '.' || x2.nom OR v_cible LIKE '%.' || n2.etiquette || '.' || x2.nom)) THEN
      RAISE EXCEPTION 'CNAME hors de l''écosystème ou d''une autre organisation : %', NEW.valeur
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSE
    SELECT count(*) INTO autres FROM enregistrements_dns e
      WHERE e.nom_id = NEW.nom_id AND e.sous_domaine = NEW.sous_domaine AND e.type = 'CNAME' AND e.id <> NEW.id;
    IF autres > 0 THEN
      RAISE EXCEPTION 'un CNAME existe déjà sur %, aucun autre enregistrement n''y est admis', NEW.sous_domaine
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  -- Aucune boucle (DNS-09, parcours de 0020) : un CNAME ou un MX ne désigne pas son propre nom ; la chaîne des
  -- CNAME suivie depuis la cible ne revient jamais au nom écrit, quelle qu'en soit la longueur.
  IF NEW.type IN ('CNAME', 'MX') THEN
    IF lower(rtrim(NEW.valeur, '.')) = fqdn THEN
      RAISE EXCEPTION 'boucle : % se désigne lui-même', fqdn USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    WITH RECURSIVE chaine(cible) AS (
      SELECT lower(rtrim(NEW.valeur, '.'))
      UNION ALL
      SELECT lower(rtrim(e.valeur, '.'))
        FROM chaine c
        JOIN enregistrements_dns e ON e.type = 'CNAME' AND e.id <> NEW.id
        JOIN noms n2 ON n2.id = e.nom_id JOIN extensions x2 ON x2.id = n2.extension_id
       WHERE c.cible = CASE WHEN e.sous_domaine = '' THEN n2.etiquette || '.' || x2.nom
                            ELSE e.sous_domaine || '.' || n2.etiquette || '.' || x2.nom END
    ) CYCLE cible SET en_cycle USING chemin
    SELECT count(*) INTO autres FROM chaine WHERE cible = fqdn;
    IF autres > 0 THEN
      RAISE EXCEPTION 'boucle : la chaîne issue de % revient à %', NEW.valeur, fqdn
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  -- DNS-08 : sous-domaines illimités DANS LA LIMITE d'un quota, paramétrable.
  SELECT valeur INTO quota FROM quotas_registre WHERE cle = 'sous_domaines';
  SELECT count(DISTINCT e.sous_domaine) INTO autres FROM enregistrements_dns e
    WHERE e.nom_id = NEW.nom_id AND e.sous_domaine <> NEW.sous_domaine;
  IF autres + 1 > quota THEN
    RAISE EXCEPTION 'quota de sous-domaines atteint (%)', quota USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- Le déclencheur `enr_controles` (AFTER, migration 0013) appelle désormais cette fonction. Le verrou est pris
-- dans le déclencheur et tenu jusqu'à la validation : une écriture concurrente attend. Les transactions de
-- l'application sont SERIALIZABLE : si l'attente laisse un instantané périmé, PostgreSQL refuse la validation
-- (40001) et `transaction()` rejoue l'écriture, qui voit alors la ligne validée.
