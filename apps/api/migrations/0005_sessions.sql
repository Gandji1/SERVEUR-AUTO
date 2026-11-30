-- 0005 — sessions du panneau (ADM-05). Tables nouvelles seulement (ENG-09). Le témoin de session et l'état de
-- connexion ne sont jamais stockés en clair : seule leur empreinte SHA-256 l'est (ADM-12).

-- Connexion en cours (5 min au plus) : état et vérificateur PKCE, liés au témoin temporaire du navigateur.
-- PKCE lié au témoin rend le nonce OIDC superflu (RFC 9700 §2.1.1) : aucun jeton d'identité n'est utilisé.
CREATE TABLE connexions_en_cours (
  etat_empreinte bytea PRIMARY KEY CHECK (octet_length(etat_empreinte) = 32),
  temoin_empreinte bytea NOT NULL CHECK (octet_length(temoin_empreinte) = 32),
  verificateur bytea NOT NULL CHECK (octet_length(verificateur) = 32),
  realm text NOT NULL CHECK (realm IN ('plateforme', 'locataires')),
  expire_le timestamptz NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CHECK (expire_le > cree_le AND expire_le <= cree_le + interval '5 minutes')
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  temoin_empreinte bytea NOT NULL UNIQUE CHECK (octet_length(temoin_empreinte) = 32),
  utilisateur_id uuid NOT NULL REFERENCES utilisateurs (id),
  realm text NOT NULL CHECK (realm IN ('plateforme', 'locataires')),
  adresse inet,
  agent text CONSTRAINT sessions_sans_secret CHECK (agent IS NULL OR (length(agent) <= 300 AND sans_secret(to_jsonb(agent)))),
  derniere_activite timestamptz NOT NULL DEFAULT now(),
  expire_max timestamptz NOT NULL,
  revoque_le timestamptz,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CHECK (expire_max > cree_le AND expire_max <= cree_le + interval '12 hours'),
  CHECK (revoque_le IS NULL OR revoque_le >= cree_le)
);
CREATE INDEX sessions_par_utilisateur ON sessions (utilisateur_id) WHERE revoque_le IS NULL;
CREATE TRIGGER sessions_creation BEFORE INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER sessions_identite BEFORE UPDATE ON sessions FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER sessions_logique BEFORE DELETE ON sessions FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER sessions_sans_vidage BEFORE TRUNCATE ON sessions FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- Une révocation est définitive (même règle que les jetons d'API).
CREATE TRIGGER sessions_revocation BEFORE UPDATE ON sessions FOR EACH ROW EXECUTE FUNCTION revocation_definitive();

GRANT SELECT, INSERT, DELETE ON connexions_en_cours TO souverain_app;
GRANT SELECT ON sessions TO souverain_app;
GRANT INSERT (temoin_empreinte, utilisateur_id, realm, adresse, agent, expire_max) ON sessions TO souverain_app;
GRANT UPDATE (derniere_activite, revoque_le) ON sessions TO souverain_app;
