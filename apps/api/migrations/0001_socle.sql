-- 0001 — socle du plan de contrôle (TDR §12 ; ADM-06, ADM-11, ADM-12, ADM-13 ; E-15, E-21, E-22).
-- Identifiants UUID v7 natifs, dates timestamptz en UTC, suppression logique. Aucun secret en clair :
-- seules des références (*_ref) ou des empreintes (*_empreinte) (ADM-12).

CREATE TABLE organisations (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  identifiant text NOT NULL CHECK (identifiant ~ '^[a-z0-9](?:[a-z0-9]|-(?!-)){0,61}[a-z0-9]$'),
  nom text NOT NULL CHECK (length(nom) BETWEEN 2 AND 200),
  etat text NOT NULL DEFAULT 'ACTIVE' CHECK (etat IN ('ACTIVE', 'SUSPENDUE', 'SUPPRIMEE')),
  quotas jsonb NOT NULL DEFAULT '{}'::jsonb,
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  supprime_le timestamptz
);
CREATE UNIQUE INDEX organisations_identifiant ON organisations (identifiant) WHERE supprime_le IS NULL;

-- Les comptes vivent dans Keycloak (E-31) : la plateforme ne garde que le sujet OIDC et les appartenances.
CREATE TABLE utilisateurs (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  sujet_oidc text NOT NULL UNIQUE,
  realm text NOT NULL CHECK (realm IN ('plateforme', 'locataires')),
  etat text NOT NULL DEFAULT 'ACTIF' CHECK (etat IN ('ACTIF', 'SUSPENDU')),
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  supprime_le timestamptz
);

CREATE TABLE appartenances (
  utilisateur_id uuid NOT NULL REFERENCES utilisateurs (id),
  organisation_id uuid REFERENCES organisations (id),
  role text NOT NULL CHECK (role IN ('super_administrateur', 'operateur', 'support', 'auditeur', 'proprietaire', 'developpeur')),
  cree_le timestamptz NOT NULL DEFAULT now(),
  -- ADM-11 : un retrait de rôle est une suppression logique, qui reste dans l'historique.
  supprime_le timestamptz,
  CHECK ((role IN ('proprietaire', 'developpeur')) = (organisation_id IS NOT NULL))
);
CREATE UNIQUE INDEX appartenances_couple ON appartenances (utilisateur_id, coalesce(organisation_id, '00000000-0000-0000-0000-000000000000'::uuid), role)
  WHERE supprime_le IS NULL;

CREATE TABLE domaines (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  etiquette text NOT NULL CHECK (etiquette ~ '^(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9]|-(?!-)){0,61}[a-z0-9]$'),
  extension text NOT NULL,
  organisation_id uuid REFERENCES organisations (id),
  etat text NOT NULL CHECK (etat IN ('DISPONIBLE', 'RESERVE', 'ACTIF', 'EXPIRATION_PROCHE', 'GRACE', 'RETENTION',
    'QUARANTAINE', 'SUSPENDU', 'GRACE_SUSPENDUE', 'TRANSFERT_EN_ATTENTE', 'BLOQUE')),
  generation integer NOT NULL DEFAULT 1 CHECK (generation >= 1),
  echeance timestamptz,
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  supprime_le timestamptz
);
-- E-21 : unicité partielle — un nom redevenu disponible peut être ré-enregistré (DNS-03, DNS-06).
CREATE UNIQUE INDEX domaines_nom_tenu ON domaines (etiquette, extension) WHERE etat <> 'DISPONIBLE' AND supprime_le IS NULL;

CREATE TABLE jetons_inscription (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  jeton_empreinte bytea NOT NULL UNIQUE CHECK (octet_length(jeton_empreinte) = 32),          -- SHA-256 du jeton ; le jeton n'est jamais stocké (ADM-12)
  region text NOT NULL,
  roles text[] NOT NULL,
  expire_le timestamptz NOT NULL,
  consomme_le timestamptz,
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now()
);

-- E-22 : idempotence. La réservation (EN_COURS) est validée avant l'opération : une requête concurrente
-- reçoit 409 ; une réservation expirée (serveur tombé) peut être reprise.
CREATE TABLE idempotence (
  portee_empreinte bytea NOT NULL,
  cle text NOT NULL CHECK (length(cle) BETWEEN 8 AND 200),
  corps_empreinte bytea NOT NULL,
  etat text NOT NULL CHECK (etat IN ('EN_COURS', 'TERMINEE')),
  statut integer,
  reponse jsonb,
  reserve_jusqu_a timestamptz NOT NULL,
  detenteur uuid NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (portee_empreinte, cle)
);

-- ADM-13 : un événement par version d'agrégat, écrit dans la transaction qui modifie l'état (modèle M3).
CREATE TABLE evenements_sortants (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  agregat_type text NOT NULL,
  agregat_id uuid NOT NULL,
  sequence bigint NOT NULL CHECK (sequence >= 1),
  type text NOT NULL CHECK (type ~ '^[a-z]+\.[a-z_]+$'),
  version integer NOT NULL DEFAULT 1,
  donnees jsonb NOT NULL,
  correlation text NOT NULL,
  survenu_le timestamptz NOT NULL DEFAULT now(),
  publie_le timestamptz,
  -- Transaction qui a écrit l'événement (identifiant de premier niveau, même dans un point de sauvegarde).
  transaction_ecriture xid8 NOT NULL DEFAULT pg_current_xact_id(),
  UNIQUE (agregat_type, agregat_id, sequence)
);
CREATE INDEX evenements_a_publier ON evenements_sortants (agregat_type, agregat_id, sequence) WHERE publie_le IS NULL;

-- ADM-13 : toute version d'un agrégat (insertion ou modification) doit avoir son événement dans la même
-- transaction ; contrôle différé à la validation.
CREATE FUNCTION exiger_evenement() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- L'événement doit avoir été écrit dans CETTE transaction : un événement inséré à l'avance ne compte pas.
  IF NOT EXISTS (SELECT 1 FROM evenements_sortants
                  WHERE agregat_type = TG_ARGV[0] AND agregat_id = NEW.id AND sequence = NEW.version
                    AND transaction_ecriture = pg_current_xact_id()) THEN
    RAISE EXCEPTION 'ADM-13 : % % version % modifié sans événement', TG_ARGV[0], NEW.id, NEW.version USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER organisations_evenement AFTER INSERT OR UPDATE ON organisations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_evenement('organisation');
CREATE CONSTRAINT TRIGGER domaines_evenement AFTER INSERT OR UPDATE ON domaines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_evenement('nom');
CREATE CONSTRAINT TRIGGER utilisateurs_evenement AFTER INSERT OR UPDATE ON utilisateurs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_evenement('utilisateur');
CREATE CONSTRAINT TRIGGER jetons_evenement AFTER INSERT OR UPDATE ON jetons_inscription
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_evenement('jeton');

-- ADM-13 et ADM-01 : une appartenance (donc un rôle) fait partie de l'état désiré de l'utilisateur : l'attribuer
-- est une nouvelle version de l'utilisateur, avec son événement, dans la même transaction.
CREATE FUNCTION exiger_version_utilisateur() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM evenements_sortants e JOIN utilisateurs u ON u.id = e.agregat_id AND u.version = e.sequence
                  WHERE e.agregat_type = 'utilisateur' AND e.agregat_id = NEW.utilisateur_id
                    AND e.transaction_ecriture = pg_current_xact_id()) THEN
    RAISE EXCEPTION 'ADM-13 : appartenance de % attribuée sans nouvelle version de l''utilisateur', NEW.utilisateur_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER appartenances_evenement AFTER INSERT OR UPDATE ON appartenances
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_version_utilisateur();

-- ADM-12 : aucun secret en clair, même par écriture SQL directe. Règles JUMELLES de
-- apps/api/src/donnees/secrets.ts (un test de propriétés vérifie que les deux rendent le même verdict) :
--  1. une clé JSON est un identifiant ASCII ^[A-Za-z0-9_.-]{1,64}$ (ni homoglyphe, ni invisible, ni espace) ;
--  2. la clé, découpée en mots (camelCase, _ . -), désigne un secret si un mot est un nom de secret, si le
--     dernier mot est une abréviation (pass, pwd, pw) ou si elle contient une locution (api key, mot de passe…) ;
--     sa valeur doit alors être exactement « [masqué] » ;
--  3. exception typée : dernier mot de métadonnée (id, ref, max, empreinte…) ET valeur du type attendu ;
--  4. une valeur ou une clé qui a la forme d'un secret connu est refusée quel que soit son nom.
-- Toute colonne de texte ou JSON porte ce contrôle ou une énumération (test « couverture des colonnes »).
CREATE FUNCTION valeur_secrete(t text) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT t ~ '-----BEGIN [A-Z0-9 ]*PRIVATE KEY'
      OR t ~ 'eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}'
      OR t ~ '[Bb][Ee][Aa][Rr][Ee][Rr][\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]{16,}'
      OR t ~ '[Bb]asic[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+(?:[A-Za-z0-9+/]{4}){2,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?(?![A-Za-z0-9+/=])'
      OR t ~ '[A-Za-z][A-Za-z0-9+.-]*://[^/:@\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*:[^/@\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+@'
      OR t ~ '[?&](access_token|token|api_key|apikey|key|secret|password|passwd|sig|signature)=[^&#\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]{8,}'
      OR t ~ '(ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}'
      OR t ~ 'github_pat_[A-Za-z0-9_]{40,}'
      OR t ~ 'glpat-[A-Za-z0-9_-]{20,}'
      OR t ~ 'xox[abprs]-[A-Za-z0-9-]{10,}'
      OR t ~ 'sk-[A-Za-z0-9_-]{20,}'
      OR t ~ 'sk_(live|test)_[A-Za-z0-9]{16,}'
      OR t ~ 'AIza[0-9A-Za-z_-]{35}'
      OR t ~ 'AKIA[0-9A-Z]{16}'
      OR t ~ 'AGE-SECRET-KEY-1[0-9A-Z]{50,}'
      OR t ~ 'snk_[0-9a-f]{72}'
      OR t ~ 'whsec_[A-Za-z0-9+/]{20,}'
$$;

CREATE FUNCTION mots_de_cle(k text) RETURNS text[] LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT array_remove(regexp_split_to_array(lower(
           regexp_replace(regexp_replace(regexp_replace(regexp_replace(k,
             '([a-z0-9])([A-Z])', '\1_\2', 'g'), '([A-Z]+)([A-Z][a-z])', '\1_\2', 'g'),
             '([A-Za-z])([0-9])', '\1_\2', 'g'), '([0-9])([A-Za-z])', '\1_\2', 'g')), '[^a-z0-9]+'), '')
$$;

CREATE FUNCTION cle_designe_secret(k text) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT cardinality(m) > 0 AND (
           m && ARRAY['password', 'passwords', 'passwd', 'passphrase', 'passwort', 'motdepasse', 'mdp', 'secret',
                      'secrets', 'token', 'tokens', 'jeton', 'jetons', 'credential', 'credentials', 'authorization',
                      'cookie', 'cookies', 'bearer', 'tsig', 'apikey', 'privatekey', 'clepriv', 'secrete', 'secretes']
        OR m[cardinality(m)] IN ('pass', 'pwd', 'pw')
        OR array_to_string(m, ' ') ~ '(^| )(api key|private key|cle privee|cle api|mot de passe|client secret|access key|pass word|pass phrase|encryption key|signing key|secret key|master key|auth key|cle secrete|cle de chiffrement|cle chiffrement|cle maitresse|cle de signature|cle signature)( |$)')
    FROM (SELECT mots_de_cle(k) AS m) s
$$;

CREATE FUNCTION genre_metadonnee(mot text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE
    WHEN mot IN ('id', 'ids') THEN 'uuid'
    WHEN mot IN ('ref', 'refs', 'reference') THEN 'reference'
    WHEN mot IN ('max', 'min', 'nombre', 'count', 'longueur', 'length', 'duree', 'seconde', 'secondes', 'minute',
                 'minutes', 'heure', 'heures', 'jour', 'jours', 'version', 'rotation') THEN 'nombre'
    WHEN mot IN ('empreinte', 'hash') THEN 'empreinte'
    WHEN mot IN ('expire', 'expiration') THEN 'horodatage'
    WHEN mot IN ('consentement', 'actif') THEN 'booleen'
    WHEN mot IN ('portees', 'scopes') THEN 'portees'
  END
$$;

CREATE FUNCTION a_le_genre(v jsonb, g text) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE g
    WHEN 'nombre' THEN jsonb_typeof(v) = 'number'
    WHEN 'booleen' THEN jsonb_typeof(v) = 'boolean'
    WHEN 'uuid' THEN (jsonb_typeof(v) = 'string'
                        AND v #>> '{}' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
                  OR (jsonb_typeof(v) = 'array' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v) x
                        WHERE jsonb_typeof(x) <> 'string'
                           OR x #>> '{}' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'))
    WHEN 'reference' THEN jsonb_typeof(v) = 'string' AND v #>> '{}' ~ '^(sops|vault|kms):[A-Za-z0-9_.-]+([/#][A-Za-z0-9_.-]+)+$'
                          AND NOT valeur_secrete(v #>> '{}')
    WHEN 'empreinte' THEN jsonb_typeof(v) = 'string' AND v #>> '{}' ~ '^(sha256:)?[0-9a-f]{64}$'
    WHEN 'horodatage' THEN jsonb_typeof(v) = 'string' AND v #>> '{}' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$'
    WHEN 'portees' THEN jsonb_typeof(v) = 'array' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v) x
                          WHERE jsonb_typeof(x) <> 'string' OR x #>> '{}' !~ '^[a-z]+:(lire|ecrire|gerer)$')
    ELSE false
  END
$$;

CREATE FUNCTION paire_secrete(k text, v jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT v <> '"[masqué]"'::jsonb AND cle_designe_secret(k)
     AND NOT coalesce(a_le_genre(v, genre_metadonnee((mots_de_cle(k))[cardinality(mots_de_cle(k))])), false)
$$;

CREATE FUNCTION sans_secret(j jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT j IS NULL OR (
    NOT EXISTS (SELECT 1 FROM jsonb_path_query(j, 'strict $.** ? (@.type() == "string")') s
                 WHERE valeur_secrete(s #>> '{}'))
    AND NOT EXISTS (SELECT 1 FROM jsonb_path_query(j, 'strict $.** ? (@.type() == "object").keyvalue()') kv
                     WHERE kv ->> 'key' !~ '^[A-Za-z0-9_.-]{1,64}$' OR valeur_secrete(kv ->> 'key')
                        OR paire_secrete(kv ->> 'key', kv -> 'value')))
$$;
ALTER TABLE organisations ADD CONSTRAINT organisations_sans_secret
  CHECK (sans_secret(quotas) AND sans_secret(jsonb_build_array(identifiant, nom)));
ALTER TABLE utilisateurs ADD CONSTRAINT utilisateurs_sans_secret
  CHECK (sujet_oidc ~ '^[A-Za-z0-9._:@|-]{1,255}$' AND sans_secret(to_jsonb(sujet_oidc)));
ALTER TABLE domaines ADD CONSTRAINT domaines_sans_secret
  CHECK (extension ~ '^[a-z0-9](?:[a-z0-9]|-(?!-)){0,61}[a-z0-9]$' AND sans_secret(jsonb_build_array(etiquette, extension)));
ALTER TABLE jetons_inscription ADD CONSTRAINT jetons_inscription_sans_secret
  CHECK (region ~ '^[a-z0-9-]{1,63}$' AND array_to_string(roles, ',') ~ '^[a-z]{2,16}(,[a-z]{2,16})*$'
         AND sans_secret(jsonb_build_array(region, to_jsonb(roles))));
ALTER TABLE evenements_sortants ADD CONSTRAINT evenements_sans_secret
  CHECK (agregat_type ~ '^[a-z_]{1,32}$' AND sans_secret(donnees) AND sans_secret(jsonb_build_array(agregat_type, type, correlation)));
ALTER TABLE idempotence ADD CONSTRAINT idempotence_sans_secret CHECK (sans_secret(reponse) AND sans_secret(to_jsonb(cle)));

-- ADM-13 : toute modification d'un agrégat produit exactement une nouvelle version (donc un événement) ;
-- une insertion commence en version 1. Sans cela, la contrainte différée serait contournable.
CREATE FUNCTION exiger_version() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.version <> 1 THEN
    RAISE EXCEPTION 'ADM-13 : une insertion commence en version 1' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW IS DISTINCT FROM OLD AND NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'ADM-13 : toute modification incrémente la version d''exactement 1' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER organisations_version BEFORE INSERT OR UPDATE ON organisations FOR EACH ROW EXECUTE FUNCTION exiger_version();
CREATE TRIGGER domaines_version BEFORE INSERT OR UPDATE ON domaines FOR EACH ROW EXECUTE FUNCTION exiger_version();
CREATE TRIGGER utilisateurs_version BEFORE INSERT OR UPDATE ON utilisateurs FOR EACH ROW EXECUTE FUNCTION exiger_version();
CREATE TRIGGER jetons_version BEFORE INSERT OR UPDATE ON jetons_inscription FOR EACH ROW EXECUTE FUNCTION exiger_version();

-- ADM-11 : les objets référencés par l'audit ne sont jamais supprimés physiquement.
CREATE FUNCTION interdire_suppression() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'ADM-11 : suppression logique seulement (%)', TG_TABLE_NAME USING ERRCODE = '42501';
END $$;
CREATE TRIGGER organisations_logique BEFORE DELETE ON organisations FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER domaines_logique BEFORE DELETE ON domaines FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER utilisateurs_logique BEFORE DELETE ON utilisateurs FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER appartenances_logique BEFORE DELETE ON appartenances FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER jetons_logique BEFORE DELETE ON jetons_inscription FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER evenements_logique BEFORE DELETE ON evenements_sortants FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
-- TRUNCATE ne déclenche pas BEFORE DELETE : il est refusé à part, y compris en cascade depuis une table mère.
CREATE TRIGGER organisations_sans_vidage BEFORE TRUNCATE ON organisations FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER domaines_sans_vidage BEFORE TRUNCATE ON domaines FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER utilisateurs_sans_vidage BEFORE TRUNCATE ON utilisateurs FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER appartenances_sans_vidage BEFORE TRUNCATE ON appartenances FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER jetons_sans_vidage BEFORE TRUNCATE ON jetons_inscription FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER evenements_sans_vidage BEFORE TRUNCATE ON evenements_sortants FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- ADM-11 : l'identité d'un objet (identifiant, date de création) est immuable : changer l'id reviendrait à
-- effacer l'objet cité par l'audit sans suppression logique.
CREATE FUNCTION identite_immuable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.cree_le IS DISTINCT FROM OLD.cree_le THEN
    RAISE EXCEPTION 'ADM-11 : identité immuable (%)', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
-- ADM-11 : à la création, la date est celle de la transaction (jamais fournie) et l'horodatage du UUID v7 est
-- celui de l'instant présent (± 1 min) : ni date antidatée, ni identifiant daté de 1970 qui fausserait l'ordre.
-- Arguments : « id » contrôle l'identifiant ; tout autre argument nomme une colonne de date forcée à now().
CREATE FUNCTION identite_a_la_creation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE a text;
BEGIN
  -- PL/pgSQL n'évalue pas AND en court-circuit : NEW.id n'est lu que si la table a un identifiant.
  IF 'id' = ANY (TG_ARGV) THEN
    IF uuid_extract_version(NEW.id) = 7 AND uuid_extract_timestamp(NEW.id)
         NOT BETWEEN now() - interval '1 minute' AND clock_timestamp() + interval '1 minute' THEN
      RAISE EXCEPTION 'ADM-11 : identifiant v7 daté hors de l''instant de création (%)', TG_TABLE_NAME USING ERRCODE = '23514';
    END IF;
  END IF;
  -- ADM-13 : un événement appartient toujours à la transaction qui l'insère et naît non publié, même pour le
  -- propriétaire (sans cela, un événement daté d'une transaction future validerait un état sans événement).
  IF TG_TABLE_NAME = 'evenements_sortants' THEN
    NEW := jsonb_populate_record(NEW, jsonb_build_object('transaction_ecriture', pg_current_xact_id()::text, 'publie_le', NULL));
  END IF;
  FOREACH a IN ARRAY TG_ARGV LOOP
    IF a <> 'id' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object(a, now()));
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER organisations_creation BEFORE INSERT ON organisations FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER domaines_creation BEFORE INSERT ON domaines FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER utilisateurs_creation BEFORE INSERT ON utilisateurs FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER jetons_creation BEFORE INSERT ON jetons_inscription FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
-- ADM-11 et ADM-13 : un événement enregistré est immuable, même pour le propriétaire des tables ; seule sa
-- publication (publie_le, de NULL à une date) est permise. Sans cela, réécrire transaction_ecriture
-- permettrait de valider un changement d'état sans événement.
CREATE FUNCTION evenement_immuable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- Toute la ligne hors publie_le, colonnes futures comprises.
  IF to_jsonb(NEW) - 'publie_le' IS DISTINCT FROM to_jsonb(OLD) - 'publie_le'
     OR OLD.publie_le IS NOT NULL OR NEW.publie_le IS NULL THEN
    RAISE EXCEPTION 'ADM-13 : un événement est immuable ; seule sa publication est enregistrée, une fois' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER evenements_immuables BEFORE UPDATE ON evenements_sortants FOR EACH ROW EXECUTE FUNCTION evenement_immuable();
CREATE TRIGGER evenements_creation BEFORE INSERT ON evenements_sortants FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'survenu_le');

-- ADM-11 : une appartenance ne change que par son retrait logique, définitif ; ses autres colonnes sont figées.
CREATE FUNCTION appartenance_retrait_seul() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (NEW.utilisateur_id, NEW.organisation_id, NEW.role, NEW.cree_le) IS DISTINCT FROM
     (OLD.utilisateur_id, OLD.organisation_id, OLD.role, OLD.cree_le)
     OR OLD.supprime_le IS NOT NULL OR NEW.supprime_le IS NULL THEN
    RAISE EXCEPTION 'ADM-11 : une appartenance ne se modifie que par son retrait, définitif' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER appartenances_retrait BEFORE UPDATE ON appartenances FOR EACH ROW EXECUTE FUNCTION appartenance_retrait_seul();
CREATE TRIGGER appartenances_creation BEFORE INSERT ON appartenances FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('cree_le');

CREATE TRIGGER organisations_identite BEFORE UPDATE ON organisations FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER domaines_identite BEFORE UPDATE ON domaines FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER utilisateurs_identite BEFORE UPDATE ON utilisateurs FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER jetons_identite BEFORE UPDATE ON jetons_inscription FOR EACH ROW EXECUTE FUNCTION identite_immuable();

-- ADM-06 : journal d'audit en ajout seul. Les entrées sont scellées après validation par un scelleur unique
-- (verrou consultatif) qui attribue le rang dans l'ordre réel de validation et chaîne les empreintes sur le
-- contenu canonique (jsonb) : ni interblocage entre écrivains, ni fourche sous isolation sérialisable.
CREATE TABLE journal_audit (
  numero bigserial PRIMARY KEY,
  id uuid NOT NULL DEFAULT uuidv7() UNIQUE CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  auteur text NOT NULL,
  action text NOT NULL,
  ressource text NOT NULL,
  avant jsonb,
  apres jsonb,
  adresse inet,
  date timestamptz NOT NULL DEFAULT now(),
  rang bigint UNIQUE,
  contenu_scelle text,
  empreinte_precedente bytea,
  empreinte bytea,
  CHECK ((rang IS NULL) = (empreinte IS NULL) AND (rang IS NULL) = (contenu_scelle IS NULL))
);
CREATE INDEX journal_audit_a_sceller ON journal_audit (numero) WHERE rang IS NULL;
CREATE TRIGGER journal_audit_creation BEFORE INSERT ON journal_audit FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'date');
ALTER TABLE journal_audit ADD CONSTRAINT journal_audit_sans_secret
  CHECK (sans_secret(avant) AND sans_secret(apres) AND sans_secret(jsonb_build_array(auteur, action, ressource))
         AND (contenu_scelle IS NULL OR sans_secret(contenu_scelle::jsonb)));

CREATE FUNCTION journal_audit_immuable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.rang IS NULL AND NEW.rang IS NOT NULL
     AND (OLD.id, OLD.auteur, OLD.action, OLD.ressource, OLD.avant::text, OLD.apres::text, OLD.adresse, OLD.date)
         IS NOT DISTINCT FROM (NEW.id, NEW.auteur, NEW.action, NEW.ressource, NEW.avant::text, NEW.apres::text, NEW.adresse, NEW.date)
     AND current_setting('souverain.scellement', true) = 'oui' THEN
    RETURN NEW;  -- scellement unique d'une entrée non encore scellée
  END IF;
  RAISE EXCEPTION 'journal_audit est en ajout seul (ADM-06)' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER journal_audit_ajout_seul BEFORE UPDATE OR DELETE ON journal_audit
  FOR EACH ROW EXECUTE FUNCTION journal_audit_immuable();
CREATE TRIGGER journal_audit_sans_vidage BEFORE TRUNCATE ON journal_audit
  FOR EACH STATEMENT EXECUTE FUNCTION journal_audit_immuable();

CREATE FUNCTION sceller_audit() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  l record; contenu text; precedente bytea; dernier bigint; n integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(7260002);
  SELECT rang, empreinte INTO dernier, precedente FROM journal_audit WHERE rang IS NOT NULL ORDER BY rang DESC LIMIT 1;
  dernier := coalesce(dernier, 0); precedente := coalesce(precedente, '\x00'::bytea);
  PERFORM set_config('souverain.scellement', 'oui', true);
  FOR l IN SELECT * FROM journal_audit WHERE rang IS NULL ORDER BY numero FOR UPDATE LOOP
    contenu := jsonb_build_object('id', l.id, 'auteur', l.auteur, 'action', l.action, 'ressource', l.ressource,
      'avant', l.avant, 'apres', l.apres, 'adresse', host(l.adresse),
      'date', to_char(l.date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text;
    dernier := dernier + 1;
    UPDATE journal_audit SET rang = dernier, contenu_scelle = contenu, empreinte_precedente = precedente,
           empreinte = sha256(precedente || convert_to(contenu, 'UTF8')) WHERE numero = l.numero
     RETURNING empreinte INTO precedente;
    n := n + 1;
  END LOOP;
  PERFORM set_config('souverain.scellement', '', true);
  RETURN n;
END $$;

-- Rôle applicatif : l'application se CONNECTE sous ce rôle (jamais sous un superutilisateur qui en prendrait
-- l'identité : un RESET ROLE rendrait tous les droits). Ni superutilisateur, ni propriétaire des tables, ni
-- membre d'un rôle privilégié. Son mot de passe est posé par le déploiement (secret SOPS), jamais ici.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'souverain_app') THEN
    CREATE ROLE souverain_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM souverain_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
-- ADM-13 : aucune table temporaire ne peut masquer une table du schéma (les fonctions épinglent aussi leur
-- search_path, pg_temp en dernier) : le droit TEMPORARY est retiré à PUBLIC sur la base.
DO $$ BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END $$;
GRANT USAGE ON SCHEMA public TO souverain_app;
-- ADM-11 : insertion par colonne — la date de création, la suppression et la consommation ne sont jamais
-- fournies par l'application (le déclencheur identite_a_la_creation les force aussi pour le propriétaire).
GRANT SELECT ON organisations, utilisateurs, domaines, jetons_inscription TO souverain_app;
GRANT INSERT (id, identifiant, nom, etat, quotas, version) ON organisations TO souverain_app;
GRANT INSERT (id, sujet_oidc, realm, etat, version) ON utilisateurs TO souverain_app;
GRANT INSERT (id, etiquette, extension, organisation_id, etat, generation, echeance, version) ON domaines TO souverain_app;
GRANT INSERT (id, jeton_empreinte, region, roles, expire_le, version) ON jetons_inscription TO souverain_app;
-- Défense en profondeur d'ADM-11 : l'identité n'est même pas modifiable au niveau des droits.
GRANT UPDATE (identifiant, nom, etat, quotas, version, supprime_le) ON organisations TO souverain_app;
GRANT UPDATE (etat, version, supprime_le) ON utilisateurs TO souverain_app;
GRANT UPDATE (etiquette, extension, organisation_id, etat, generation, echeance, version, supprime_le) ON domaines TO souverain_app;
GRANT UPDATE (consomme_le, version) ON jetons_inscription TO souverain_app;
GRANT SELECT, INSERT (utilisateur_id, organisation_id, role) ON appartenances TO souverain_app;
GRANT UPDATE (supprime_le) ON appartenances TO souverain_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON idempotence TO souverain_app;
-- Un événement enregistré est immuable ; seul son marquage de publication change.
GRANT SELECT, UPDATE (publie_le) ON evenements_sortants TO souverain_app;
GRANT INSERT (agregat_type, agregat_id, sequence, type, version, donnees, correlation) ON evenements_sortants TO souverain_app;
-- Audit : insertion des seules colonnes de contenu ; rang, date et empreintes relèvent du scelleur.
GRANT SELECT ON journal_audit TO souverain_app;
GRANT INSERT (auteur, action, ressource, avant, apres, adresse) ON journal_audit TO souverain_app;
GRANT USAGE ON SEQUENCE journal_audit_numero_seq TO souverain_app;
REVOKE ALL ON FUNCTION sceller_audit() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sceller_audit() TO souverain_app;
