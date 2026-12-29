-- 0118 — postes d'amélioration (assistance par IA sous contrôle). Un jeton de poste est à portée réduite (lecture de
-- l'état et du diagnostic, création d'une PROPOSITION de changement), de courte durée (7 jours au plus), révocable.
-- Seule l'empreinte SHA-256 du jeton est stockée (ADM-12). Une proposition est un changement en état « DEMANDEE » :
-- elle ne s'applique jamais seule (approbation humaine et pipeline signé, ENG-10). Contrôle de secret : 0119.
CREATE TABLE jetons_poste (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  nom text NOT NULL CHECK (length(btrim(nom)) BETWEEN 1 AND 100),
  empreinte bytea NOT NULL UNIQUE CHECK (octet_length(empreinte) = 32),
  portees text[] NOT NULL CHECK (cardinality(portees) BETWEEN 1 AND 2 AND portees <@ ARRAY['poste:lire', 'poste:proposer']),
  cree_par text NOT NULL CHECK (length(btrim(cree_par)) BETWEEN 1 AND 200),
  cree_le timestamptz NOT NULL DEFAULT now(),
  expire_le timestamptz NOT NULL,
  revoque_le timestamptz,
  revoque_par text CHECK (revoque_par IS NULL OR length(btrim(revoque_par)) BETWEEN 1 AND 200),
  dernier_usage timestamptz,
  CONSTRAINT jetons_poste_duree CHECK (expire_le > cree_le AND expire_le <= cree_le + interval '7 days'),
  CONSTRAINT jetons_poste_revocation CHECK ((revoque_le IS NULL) = (revoque_par IS NULL))
);

CREATE FUNCTION jetons_poste_garde() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'un jeton de poste ne se supprime pas : il se révoque' USING ERRCODE = '42501';
  END IF;
  IF (NEW.id, NEW.nom, NEW.empreinte, NEW.portees, NEW.cree_par, NEW.cree_le, NEW.expire_le)
     IS DISTINCT FROM (OLD.id, OLD.nom, OLD.empreinte, OLD.portees, OLD.cree_par, OLD.cree_le, OLD.expire_le) THEN
    RAISE EXCEPTION 'un jeton de poste ne se modifie pas' USING ERRCODE = '23514';
  END IF;
  IF OLD.revoque_le IS NOT NULL AND (NEW.revoque_le IS DISTINCT FROM OLD.revoque_le OR NEW.revoque_par IS DISTINCT FROM OLD.revoque_par) THEN
    RAISE EXCEPTION 'jeton de poste déjà révoqué' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER jetons_poste_immuable BEFORE UPDATE OR DELETE ON jetons_poste
  FOR EACH ROW EXECUTE FUNCTION jetons_poste_garde();
GRANT SELECT, INSERT ON jetons_poste TO souverain_app;
GRANT UPDATE (revoque_le, revoque_par, dernier_usage) ON jetons_poste TO souverain_app;

-- Propositions : lien changement → poste, en ajout seul. L'origine est une constante du schéma.
CREATE TABLE propositions_poste (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  changement_id uuid NOT NULL UNIQUE REFERENCES changements (id),
  poste_ref uuid NOT NULL REFERENCES jetons_poste (id),
  origine text NOT NULL DEFAULT 'poste_amelioration' CHECK (origine = 'poste_amelioration'),
  diagnostic_empreinte text CHECK (diagnostic_empreinte IS NULL OR diagnostic_empreinte ~ '^sha256:[0-9a-f]{64}$'),
  cree_le timestamptz NOT NULL DEFAULT now()
);

-- Paquets de diagnostic produits : l'empreinte et l'auteur, jamais le contenu.
CREATE TABLE paquets_diagnostic (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  empreinte text NOT NULL CHECK (empreinte ~ '^sha256:[0-9a-f]{64}$'),
  demandeur text NOT NULL CHECK (length(btrim(demandeur)) BETWEEN 1 AND 200),
  octets integer NOT NULL CHECK (octets >= 1),
  masque integer NOT NULL CHECK (masque >= 0),
  adresses_privees_masquees boolean NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION postes_ajout_seul() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'table en ajout seul (%)', TG_OP USING ERRCODE = '42501';
END
$$;
CREATE TRIGGER propositions_poste_immuable BEFORE UPDATE OR DELETE ON propositions_poste
  FOR EACH ROW EXECUTE FUNCTION postes_ajout_seul();
CREATE TRIGGER paquets_diagnostic_immuable BEFORE UPDATE OR DELETE ON paquets_diagnostic
  FOR EACH ROW EXECUTE FUNCTION postes_ajout_seul();
GRANT SELECT, INSERT ON propositions_poste TO souverain_app;
GRANT SELECT, INSERT ON paquets_diagnostic TO souverain_app;
