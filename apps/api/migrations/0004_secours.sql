-- 0004 — compte de secours scellé (SEC-07, E-31 §5). Tables nouvelles seulement (ENG-09).
-- Seule l'empreinte scrypt du secret est stockée (ADM-12) ; le secret est partagé en 5 parts (3 suffisent),
-- remises à cinq personnes distinctes. L'application ne peut ni lire ni modifier ce scellement autrement qu'en
-- le lisant pour comparer ; seul le propriétaire (cérémonie) l'écrit.
CREATE TABLE compte_secours (
  id smallint PRIMARY KEY CHECK (id = 1),
  sel bytea NOT NULL CHECK (octet_length(sel) = 16),
  empreinte bytea NOT NULL CHECK (octet_length(empreinte) = 32),
  scelle_le timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions_secours (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  empreinte bytea NOT NULL UNIQUE CHECK (octet_length(empreinte) = 32),
  expire_le timestamptz NOT NULL,
  revoque_le timestamptz,
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CHECK (expire_le > cree_le AND expire_le <= cree_le + interval '1 hour')
);
CREATE CONSTRAINT TRIGGER sessions_secours_evenement AFTER INSERT OR UPDATE ON sessions_secours
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_evenement('secours');
CREATE TRIGGER sessions_secours_version BEFORE INSERT OR UPDATE ON sessions_secours FOR EACH ROW EXECUTE FUNCTION exiger_version();
CREATE TRIGGER sessions_secours_creation BEFORE INSERT ON sessions_secours FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER sessions_secours_identite BEFORE UPDATE ON sessions_secours FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER sessions_secours_logique BEFORE DELETE ON sessions_secours FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER sessions_secours_sans_vidage BEFORE TRUNCATE ON sessions_secours FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
GRANT SELECT ON compte_secours, sessions_secours TO souverain_app;
GRANT INSERT (empreinte, expire_le) ON sessions_secours TO souverain_app;
GRANT UPDATE (revoque_le, version) ON sessions_secours TO souverain_app;
