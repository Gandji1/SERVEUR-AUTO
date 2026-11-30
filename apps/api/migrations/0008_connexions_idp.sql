-- 0008 — ADM-06 : journal des connexions. Les événements de connexion de Keycloak (réussites, échecs,
-- déconnexions) sont recopiés dans journal_audit ; cette table retient les identifiants déjà recopiés pour qu'une
-- même connexion ne soit jamais journalisée deux fois (collecte idempotente, plusieurs instances). Ajout seul.
CREATE TABLE connexions_idp_vues (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f-]{36}$'),
  realm text NOT NULL CHECK (realm ~ '^[a-z0-9-]{1,64}$'),
  CONSTRAINT connexions_idp_vues_sans_secret CHECK (sans_secret(to_jsonb(id)) AND sans_secret(to_jsonb(realm))),
  survenue_le timestamptz NOT NULL,
  vue_le timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX connexions_idp_vues_recentes ON connexions_idp_vues (realm, survenue_le DESC);
CREATE TRIGGER connexions_idp_vues_logique BEFORE DELETE ON connexions_idp_vues FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
GRANT SELECT, INSERT (id, realm, survenue_le) ON connexions_idp_vues TO souverain_app;
