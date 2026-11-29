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
  CHECK ((role IN ('proprietaire', 'developpeur')) = (organisation_id IS NOT NULL))
);
CREATE UNIQUE INDEX appartenances_couple ON appartenances (utilisateur_id, coalesce(organisation_id, '00000000-0000-0000-0000-000000000000'::uuid), role);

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
CREATE FUNCTION exiger_evenement() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE FUNCTION exiger_version_utilisateur() RETURNS trigger LANGUAGE plpgsql AS $$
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

-- ADM-12 : aucun JSON stocké ne peut porter un secret en clair, même par écriture SQL directe :
--  - une clé qui désigne un secret vaut exactement la chaîne « [masqué] » (un tableau, un nombre ou un objet sous
--    une telle clé est refusé) ; les noms courts (pass, pwd) ne comptent que comme mot entier ou segment camelCase ;
--  - une clé ne contient ni lettre grecque ou cyrillique, ni forme pleine chasse, ni caractère invisible
--    (homoglyphes qui déjoueraient la reconnaissance du nom) ;
--  - aucune valeur n'a la forme d'une clé privée, d'un JWT, d'un en-tête Bearer ou d'un jeton connu.
-- Limite assumée : un jeton opaque sous un nom anodin n'est pas reconnaissable ; le masquage applicatif
-- (masquerSecrets) et la revue de chaque nouvelle colonne restent la première ligne (ADM-12, contrôle I).
CREATE FUNCTION sans_secret(j jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT j IS NULL OR NOT (
    jsonb_path_exists(j, 'strict $.** ? (@.type() == "object").keyvalue() ? ((@.key like_regex "(mot[ _.-]?de[ _.-]?passe|password|passwd|passphrase|secret|token|jeton|cle[ _.-]?privee|private[ _.-]?key|api[ _.-]?key|cle[ _.-]?api|credential|authorization|cookie|tsig|bearer)" flag "i" || @.key like_regex "(^|[^A-Za-z0-9])(pass|pwd|mdp)([^A-Za-z0-9]|$)" flag "i" || @.key like_regex "[a-z0-9](Pass|Pwd|Mdp)([A-Z0-9_.-]|$)") && (@.value.type() != "string" || @.value != "[masqué]"))')
    OR jsonb_path_exists(j, 'strict $.** ? (@.type() == "object").keyvalue() ? (@.key like_regex "[Ͱ-ϿЀ-ԯ＀-￯­​-‏ -‮⁠-⁤﻿]")')
    OR jsonb_path_exists(j, 'strict $.** ? (@.type() == "string" && (@ like_regex "-----BEGIN [A-Z ]*PRIVATE KEY-----" || @ like_regex "eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}" || @ like_regex "Bearer\\s+[^\\s]{16,}" flag "i" || @ like_regex "(ghp_|gho_|ghs_|AKIA|AGE-SECRET-KEY-1)[A-Za-z0-9]{16,}"))'));
$$;
ALTER TABLE organisations ADD CONSTRAINT organisations_sans_secret CHECK (sans_secret(quotas));
ALTER TABLE evenements_sortants ADD CONSTRAINT evenements_sans_secret CHECK (sans_secret(donnees) AND sans_secret(to_jsonb(correlation)));
ALTER TABLE idempotence ADD CONSTRAINT idempotence_sans_secret CHECK (sans_secret(reponse));

-- ADM-13 : toute modification d'un agrégat produit exactement une nouvelle version (donc un événement) ;
-- une insertion commence en version 1. Sans cela, la contrainte différée serait contournable.
CREATE FUNCTION exiger_version() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE FUNCTION interdire_suppression() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ADM-11 : suppression logique seulement (%)', TG_TABLE_NAME USING ERRCODE = '42501';
END $$;
CREATE TRIGGER organisations_logique BEFORE DELETE ON organisations FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER domaines_logique BEFORE DELETE ON domaines FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER utilisateurs_logique BEFORE DELETE ON utilisateurs FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
-- TRUNCATE ne déclenche pas BEFORE DELETE : il est refusé à part, y compris en cascade depuis une table mère.
CREATE TRIGGER organisations_sans_vidage BEFORE TRUNCATE ON organisations FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER domaines_sans_vidage BEFORE TRUNCATE ON domaines FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER utilisateurs_sans_vidage BEFORE TRUNCATE ON utilisateurs FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER appartenances_sans_vidage BEFORE TRUNCATE ON appartenances FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER jetons_sans_vidage BEFORE TRUNCATE ON jetons_inscription FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER evenements_sans_vidage BEFORE TRUNCATE ON evenements_sortants FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- ADM-11 : l'identité d'un objet (identifiant, date de création) est immuable : changer l'id reviendrait à
-- effacer l'objet cité par l'audit sans suppression logique.
CREATE FUNCTION identite_immuable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.cree_le IS DISTINCT FROM OLD.cree_le THEN
    RAISE EXCEPTION 'ADM-11 : identité immuable (%)', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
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
ALTER TABLE journal_audit ADD CONSTRAINT journal_audit_sans_secret
  CHECK (sans_secret(avant) AND sans_secret(apres) AND sans_secret(jsonb_build_array(auteur, action, ressource)));

CREATE FUNCTION journal_audit_immuable() RETURNS trigger LANGUAGE plpgsql AS $$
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
GRANT USAGE ON SCHEMA public TO souverain_app;
GRANT SELECT, INSERT ON organisations, utilisateurs, domaines, jetons_inscription TO souverain_app;
-- Défense en profondeur d'ADM-11 : l'identité n'est même pas modifiable au niveau des droits.
GRANT UPDATE (identifiant, nom, etat, quotas, version, supprime_le) ON organisations TO souverain_app;
GRANT UPDATE (etat, version, supprime_le) ON utilisateurs TO souverain_app;
GRANT UPDATE (etiquette, extension, organisation_id, etat, generation, echeance, version, supprime_le) ON domaines TO souverain_app;
GRANT UPDATE (consomme_le, version) ON jetons_inscription TO souverain_app;
GRANT SELECT, INSERT ON appartenances TO souverain_app;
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
