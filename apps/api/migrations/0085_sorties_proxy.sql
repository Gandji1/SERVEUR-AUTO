-- 0085 — T5-01 (SVC-11, APP-12, E-36 §8) : proxy de sortie. Tables nouvelles seulement (ENG-09).
-- • ports_proxy_sortie : un port d'écoute du proxy par application. L'application est reconnue par le port sur lequel
--   elle se connecte (la politique réseau de son espace n'ouvre QUE ce port), jamais par une adresse de pod.
-- • regles_sortie (TDR « egress_rules » : application, domaine autorisé, approbateur, expiration) : le nom d'hôte
--   exact et le port qu'une application a déclarés dans son manifeste (spec.network.egress). Une règle naît
--   DEMANDEE ; un opérateur l'approuve avec une expiration et des quotas ; sans approbation, rien ne passe.
-- • journal_sortie : tout sortant, autorisé ou refusé (destination, volume), en ajout seul.
CREATE TABLE ports_proxy_sortie (
  application_id uuid PRIMARY KEY REFERENCES applications (id),
  port integer NOT NULL UNIQUE CHECK (port BETWEEN 1024 AND 65535),
  cree_le timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE regles_sortie (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  application_id uuid NOT NULL REFERENCES applications (id),
  -- Nom exact, minuscules, au moins deux étiquettes : ni caractère de contrôle ni espace (le nom est écrit tel quel
  -- dans la configuration du proxy), ni joker, ni adresse littérale (une adresse n'est pas un domaine déclaré).
  hote text NOT NULL CHECK (length(hote) <= 253
    AND hote ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
    AND hote !~ '^[0-9.]+$'),
  port integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  motif text NOT NULL CHECK (length(motif) BETWEEN 10 AND 500),
  etat text NOT NULL DEFAULT 'DEMANDEE' CHECK (etat IN ('DEMANDEE', 'APPROUVEE', 'REFUSEE', 'REVOQUEE')),
  demande_le timestamptz NOT NULL DEFAULT now(),
  decide_par text CHECK (decide_par IS NULL OR length(decide_par) BETWEEN 1 AND 200),
  decide_le timestamptz,
  motif_decision text CHECK (motif_decision IS NULL OR length(motif_decision) BETWEEN 1 AND 500),
  expire_le timestamptz,
  quota_requetes_heure integer NOT NULL CHECK (quota_requetes_heure BETWEEN 1 AND 1000000),
  quota_octets_jour bigint NOT NULL CHECK (quota_octets_jour BETWEEN 1 AND 1099511627776),
  maj_le timestamptz NOT NULL DEFAULT now(),
  -- Une règle APPROUVEE a un approbateur, une date de décision et une expiration : sans eux la base la refuse,
  -- même en SQL direct (SVC-11 : la demande est approuvée par un opérateur).
  CONSTRAINT regles_sortie_approbation CHECK (etat <> 'APPROUVEE'
    OR (decide_par IS NOT NULL AND decide_le IS NOT NULL AND expire_le IS NOT NULL AND expire_le > decide_le))
);
-- Une seule règle vivante par destination et application ; une règle refusée ou révoquée peut être redemandée.
CREATE UNIQUE INDEX regles_sortie_vivante ON regles_sortie (application_id, hote, port)
  WHERE etat IN ('DEMANDEE', 'APPROUVEE');
CREATE INDEX regles_sortie_etat ON regles_sortie (etat);

CREATE TABLE journal_sortie (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Clé de la ligne du journal du proxy (instance:fichier:décalage) : l'ingestion est idempotente (INV-07).
  cle_source text NOT NULL UNIQUE CHECK (length(cle_source) BETWEEN 1 AND 200),
  region text NOT NULL DEFAULT region_locale() CHECK (length(region) BETWEEN 1 AND 63),
  instant timestamptz NOT NULL,
  -- Nul si le port n'appartient à aucune application connue : la tentative est journalisée quand même.
  application_id uuid REFERENCES applications (id),
  port_proxy integer CHECK (port_proxy IS NULL OR port_proxy BETWEEN 1 AND 65535),
  -- Le nom d'hôte et le port seuls : jamais le chemin ni la requête d'une URL (ils peuvent porter un jeton).
  hote text NOT NULL CHECK (length(hote) BETWEEN 1 AND 253),
  port integer CHECK (port IS NULL OR port BETWEEN 0 AND 65535),
  methode text NOT NULL CHECK (length(methode) BETWEEN 1 AND 20),
  decision text NOT NULL CHECK (decision IN ('AUTORISEE', 'REFUSEE')),
  motif text CHECK (motif IS NULL OR motif IN ('NON_AUTORISEE', 'QUOTA', 'PORT_INCONNU', 'ADRESSE_INTERNE', 'ERREUR')),
  octets_envoyes bigint NOT NULL DEFAULT 0 CHECK (octets_envoyes >= 0),
  octets_recus bigint NOT NULL DEFAULT 0 CHECK (octets_recus >= 0),
  CONSTRAINT journal_sortie_motif_du_refus CHECK ((decision = 'REFUSEE') = (motif IS NOT NULL))
);
CREATE INDEX journal_sortie_consommation ON journal_sortie (application_id, hote, port, instant);

CREATE FUNCTION journal_sortie_ajout_seul() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'SVC-11 : le journal des sorties est en ajout seul (%)', TG_OP USING ERRCODE = '42501';
END
$$;
CREATE TRIGGER journal_sortie_immuable BEFORE UPDATE OR DELETE ON journal_sortie
  FOR EACH ROW EXECUTE FUNCTION journal_sortie_ajout_seul();
CREATE TRIGGER journal_sortie_sans_vidage BEFORE TRUNCATE ON journal_sortie
  FOR EACH STATEMENT EXECUTE FUNCTION journal_sortie_ajout_seul();

-- CLU-02 : les règles et les ports sont des décisions du registre, écrites dans la région d'écriture ; le journal est
-- écrit dans la région où le proxy a vu passer la requête (INV-08).
CREATE TRIGGER regles_sortie_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON regles_sortie
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();
CREATE TRIGGER ports_proxy_sortie_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON ports_proxy_sortie
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();

GRANT SELECT, INSERT, UPDATE ON regles_sortie, ports_proxy_sortie TO souverain_app;
GRANT SELECT, INSERT ON journal_sortie TO souverain_app;
