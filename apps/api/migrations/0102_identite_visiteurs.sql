-- 0102 — T5-02 (SVC-02, SVC-03, JUR-07, E-31) : identité des visiteurs (« compte souverain »). Tables nouvelles
-- seulement (ENG-09). Le compte vit dans Keycloak, realm `visiteurs` (ADR-50) ; la plateforme ne garde que le strict
-- nécessaire, sans adresse ni agent, et sans courriel ni nom (minimisation).

-- Adoption facultative par une application : jamais par obligation (SVC-02). Un client Keycloak par application
-- (client_id propre : pas de client partagé entre applications, donc pas de mélange d'émetteurs ni de jetons).
CREATE FUNCTION redirections_valides(uris text[]) RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT cardinality(uris) BETWEEN 1 AND 5
     AND NOT EXISTS (SELECT 1 FROM unnest(uris) u
                      WHERE u IS NULL OR length(u) > 512
                         OR u !~ '^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+(/[A-Za-z0-9._~/-]*)?$'
                         OR u ~ '(\.\./|/\./|//.*//|/\.\.$|/\.$)')
$$;

CREATE TABLE adoptions_identite_visiteurs (
  application_id uuid PRIMARY KEY REFERENCES applications (id),
  client_id text NOT NULL UNIQUE CHECK (client_id ~ '^visiteur-[a-z0-9][a-z0-9-]{0,40}-[0-9a-f]{8}$'),
  redirect_uris text[] NOT NULL CHECK (redirections_valides(redirect_uris)),
  etat text NOT NULL DEFAULT 'ACTIVE' CHECK (etat IN ('ACTIVE', 'RETIREE')),
  adopte_par text NOT NULL CHECK (length(adopte_par) BETWEEN 1 AND 200),
  adopte_le timestamptz NOT NULL DEFAULT now(),
  retire_le timestamptz,
  maj_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT adoptions_identite_retrait CHECK ((etat = 'RETIREE') = (retire_le IS NOT NULL))
);

-- Défense en profondeur (redirection non validée) : même en SQL direct, chaque adresse de retour reste sur le domaine
-- de l'application (exactement ce domaine ou l'un de ses sous-domaines), jamais ailleurs.
CREATE FUNCTION adoption_redirections_dans_domaine() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE d text; u text; h text;
BEGIN
  SELECT a.domaine INTO d FROM applications a WHERE a.id = NEW.application_id;
  FOREACH u IN ARRAY NEW.redirect_uris LOOP
    h := substring(u FROM '^https://([^/]+)');
    IF h IS NULL OR d IS NULL OR NOT (h = d OR h LIKE '%.' || d) THEN
      RAISE EXCEPTION 'adresse de retour hors du domaine de l’application' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER adoptions_identite_domaine BEFORE INSERT OR UPDATE ON adoptions_identite_visiteurs
  FOR EACH ROW EXECUTE FUNCTION adoption_redirections_dans_domaine();

-- Comptes souverains : identifiant interne pseudonyme + sujet OIDC. À la suppression (JUR-07) le compte passe SUPPRIME
-- immédiatement (plus aucune session ni connexion) ; le sujet en clair n'est gardé que le temps de supprimer l'identité
-- chez Keycloak, puis effacé : il ne reste que l'empreinte, qui sert à refuser un jeton encore valide.
CREATE TABLE comptes_souverains (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  sujet_empreinte text NOT NULL UNIQUE CHECK (sujet_empreinte ~ '^[0-9a-f]{64}$'),
  sujet_oidc text UNIQUE CHECK (sujet_oidc IS NULL OR sujet_oidc ~ '^[A-Za-z0-9._:@|-]{1,255}$'),
  etat text NOT NULL DEFAULT 'ACTIF' CHECK (etat IN ('ACTIF', 'SUPPRIME')),
  cree_le timestamptz NOT NULL DEFAULT now(),
  derniere_connexion_le timestamptz,
  supprime_le timestamptz,
  identite_supprimee_le timestamptz,
  CONSTRAINT comptes_souverains_etat CHECK (
    (etat = 'ACTIF' AND sujet_oidc IS NOT NULL AND supprime_le IS NULL AND identite_supprimee_le IS NULL)
    OR (etat = 'SUPPRIME' AND supprime_le IS NOT NULL AND (identite_supprimee_le IS NULL) = (sujet_oidc IS NOT NULL)))
);
-- Une suppression est définitive : un compte supprimé ne redevient jamais actif, et son identifiant ne change pas.
CREATE FUNCTION compte_souverain_suppression_definitive() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.etat = 'SUPPRIME' AND NEW.etat <> 'SUPPRIME' THEN
    RAISE EXCEPTION 'un compte souverain supprimé ne revient jamais' USING ERRCODE = '23514';
  END IF;
  IF NEW.id <> OLD.id OR NEW.sujet_empreinte <> OLD.sujet_empreinte THEN
    RAISE EXCEPTION 'identité du compte immuable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER comptes_souverains_definitif BEFORE UPDATE ON comptes_souverains
  FOR EACH ROW EXECUTE FUNCTION compte_souverain_suppression_definitive();
CREATE TRIGGER comptes_souverains_sans_vidage BEFORE TRUNCATE ON comptes_souverains
  FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER comptes_souverains_logique BEFORE DELETE ON comptes_souverains
  FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- Connexion en cours (5 min au plus) : état, vérificateur PKCE et nonce, liés au témoin du navigateur. Rien en clair.
CREATE TABLE connexions_visiteurs_en_cours (
  etat_empreinte bytea PRIMARY KEY CHECK (octet_length(etat_empreinte) = 32),
  temoin_empreinte bytea NOT NULL CHECK (octet_length(temoin_empreinte) = 32),
  verificateur bytea NOT NULL CHECK (octet_length(verificateur) = 32),
  nonce_empreinte bytea NOT NULL CHECK (octet_length(nonce_empreinte) = 32),
  expire_le timestamptz NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CHECK (expire_le > cree_le AND expire_le <= cree_le + interval '5 minutes')
);

-- Sessions de la console « mon compte souverain » : ni adresse ni agent conservés.
CREATE TABLE sessions_visiteurs (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  temoin_empreinte bytea NOT NULL UNIQUE CHECK (octet_length(temoin_empreinte) = 32),
  compte_id uuid NOT NULL REFERENCES comptes_souverains (id),
  authentifie_le timestamptz NOT NULL DEFAULT now(),
  derniere_activite timestamptz NOT NULL DEFAULT now(),
  expire_max timestamptz NOT NULL,
  revoque_le timestamptz,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CHECK (expire_max > cree_le AND expire_max <= cree_le + interval '12 hours'),
  CHECK (revoque_le IS NULL OR revoque_le >= cree_le)
);
CREATE INDEX sessions_visiteurs_compte ON sessions_visiteurs (compte_id);
CREATE TRIGGER sessions_visiteurs_revocation BEFORE UPDATE ON sessions_visiteurs
  FOR EACH ROW EXECUTE FUNCTION revocation_definitive();

GRANT SELECT, INSERT, UPDATE ON adoptions_identite_visiteurs TO souverain_app;
GRANT SELECT, INSERT, UPDATE ON comptes_souverains TO souverain_app;
GRANT SELECT, INSERT, DELETE ON connexions_visiteurs_en_cours TO souverain_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions_visiteurs TO souverain_app;
