-- 0003 — extensions du réseau souverain (DNS-02, DNS-17, décision D1). Compatible avec le code précédent
-- (ENG-09) : table nouvelle seulement. La règle de création (racine publique, noms spéciaux) est appliquée par
-- l'API avec le contrat partagé (contracts/src/extensions.ts) ; la base garantit la forme et l'unicité.
CREATE TABLE extensions (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  nom text NOT NULL UNIQUE CHECK (nom ~ '^(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9]|-(?!-)){0,61}[a-z0-9]$'),
  etat text NOT NULL DEFAULT 'ACTIVE' CHECK (etat IN ('ACTIVE', 'RETIREE')),
  cree_par uuid NOT NULL REFERENCES utilisateurs (id),
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT extensions_sans_secret CHECK (sans_secret(to_jsonb(nom)))
);
CREATE CONSTRAINT TRIGGER extensions_evenement AFTER INSERT OR UPDATE ON extensions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION exiger_evenement('extension');
CREATE TRIGGER extensions_version BEFORE INSERT OR UPDATE ON extensions FOR EACH ROW EXECUTE FUNCTION exiger_version();
CREATE TRIGGER extensions_creation BEFORE INSERT ON extensions FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER extensions_identite BEFORE UPDATE ON extensions FOR EACH ROW EXECUTE FUNCTION identite_immuable();
CREATE TRIGGER extensions_logique BEFORE DELETE ON extensions FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER extensions_sans_vidage BEFORE TRUNCATE ON extensions FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
GRANT SELECT ON extensions TO souverain_app;
GRANT INSERT (nom, cree_par) ON extensions TO souverain_app;
GRANT UPDATE (etat, version) ON extensions TO souverain_app;
