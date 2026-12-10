-- DAT-01 : une base et un rôle DÉDIÉS par application Bronze ou Argent, dans une grappe mutualisée.
-- Aucun rôle ne peut lire la base d'autrui : la séparation est portée par PostgreSQL, pas par l'application.
--
-- Idempotent : rejouer ce script sur une base déjà attribuée ne change rien (INV-07).
-- Paramètres (psql -v) : app = identifiant de l'application ; mdp = mot de passe du rôle, tiré au hasard par
-- l'appelant et jamais écrit ici ; limite_connexions, duree_requete_ms, taille_mo (DAT-04).
--
-- Exécuté sur la base `postgres` de la grappe, par un rôle d'administration.

\set base :app
\set role_app :app

-- Le rôle de l'application : aucun privilège hérité, aucune création de base, aucun rôle.
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT '
              'CONNECTION LIMIT %s', :'role_app', :'mdp', :'limite_connexions')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'role_app') \gexec
SELECT format('ALTER ROLE %I CONNECTION LIMIT %s', :'role_app', :'limite_connexions') \gexec
-- DAT-04 : durée maximale d'une requête, par rôle ; une requête plus longue est interrompue par le serveur.
SELECT format('ALTER ROLE %I SET statement_timeout = %L', :'role_app', :'duree_requete_ms' || 'ms') \gexec
SELECT format('ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', :'role_app', '60s') \gexec

-- La base de l'application, dont elle est propriétaire.
SELECT format('CREATE DATABASE %I OWNER %I', :'base', :'role_app')
  WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'base') \gexec
-- DAT-01 : personne d'autre ne s'y connecte. REVOKE sur PUBLIC : sans cela tout rôle de la grappe le peut.
SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', :'base') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'base', :'role_app') \gexec
-- DAT-04 : la taille maximale est DÉCLARÉE et mesurable. PostgreSQL n'offre aucune limite dure par base ;
-- la limite est donc tenue par la supervision, qui compare la taille réelle à la limite déclarée et alerte
-- avant le seuil de scission (DAT-05). La déclaration vit dans la grappe, à côté des bases qu'elle borne.
CREATE SCHEMA IF NOT EXISTS plateforme;
REVOKE ALL ON SCHEMA plateforme FROM PUBLIC;
CREATE TABLE IF NOT EXISTS plateforme.limites_bases (
  base text PRIMARY KEY,
  limite_mo integer NOT NULL CHECK (limite_mo > 0),
  limite_connexions integer NOT NULL CHECK (limite_connexions > 0),
  duree_requete_ms integer NOT NULL CHECK (duree_requete_ms > 0),
  declare_le timestamptz NOT NULL DEFAULT now()
);
INSERT INTO plateforme.limites_bases (base, limite_mo, limite_connexions, duree_requete_ms)
  VALUES (:'base', :'taille_mo'::integer, :'limite_connexions'::integer, :'duree_requete_ms'::integer)
  ON CONFLICT (base) DO UPDATE SET limite_mo = excluded.limite_mo,
    limite_connexions = excluded.limite_connexions, duree_requete_ms = excluded.duree_requete_ms;

-- E-30 §1 : aucune base de la grappe n'est ouverte à PUBLIC, bases d'amorçage comprises (sans cela un locataire
-- lit la taille de « app » ou de « postgres », constaté par la vérification indépendante). Les superutilisateurs
-- (opérateur, plateforme) ne sont pas concernés.
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', datname) FROM pg_database WHERE datallowconn \gexec
-- Les rôles de l'OPÉRATEUR gardent l'accès à « postgres » : sans lui, un ancien primaire ne se resynchronise plus
-- (pg_rewind se connecte à « postgres » en tant que streaming_replica : constaté le 2026-12-07, l'instance restait
-- à 0/1 après la perte du primaire — « permission denied for database postgres ») et le mutualiseur ne peut plus
-- interroger les mots de passe. Ils ne sont pas des rôles d'application et n'ont aucun autre droit ici.
SELECT format('GRANT CONNECT ON DATABASE postgres TO %I', rolname) FROM pg_roles
  WHERE rolname IN ('streaming_replica', 'cnpg_pooler_pgbouncer') \gexec
-- Dans la base de l'application : les catalogues partagés sont fermés à PUBLIC (les droits sur un catalogue sont
-- enregistrés base par base) ; aucun schéma public inscriptible par autrui.
\c :base
REVOKE SELECT ON pg_catalog.pg_database, pg_catalog.pg_roles, pg_catalog.pg_stat_activity FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
