-- 0095 — facturation (T5-06 : FIN-01, FIN-02). Tables nouvelles seulement (ENG-09) ; contraintes de secret ajoutées NOT VALID
-- puis validées (ADM-12). Une ligne publiée ne se modifie ni ne se supprime : changer un tarif ou un paramètre, c'est
-- publier une NOUVELLE version (FIN-01 : « modifiables et versionnés »). Aucune valeur n'est fournie par défaut : sans
-- paramètres publiés, aucune facture n'est émise (échec fermé, JUR-12 : taxes, mentions, conservation à qualifier par le MOA).

CREATE FUNCTION facturation_interdire_modification() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'FIN-02 : enregistrement comptable immuable (%) ; corriger par une nouvelle version, un avoir ou une annulation', TG_TABLE_NAME
    USING ERRCODE = '42501';
END $$;

-- Enfant inséré dans la transaction qui a créé son parent, et seulement elle : un plan, une facture ou un relevé publié
-- ne reçoit jamais de ligne après coup. Arguments : table parente, colonne de rattachement.
CREATE FUNCTION facturation_enfant_meme_transaction() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE ok boolean;
BEGIN
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE id = $1 AND cree_le = now())', TG_ARGV[0])
    INTO ok USING (to_jsonb(NEW) ->> TG_ARGV[1])::uuid;
  IF NOT ok THEN
    RAISE EXCEPTION 'FIN-02 : une ligne ne s''ajoute qu''à la création de son parent (%)', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

-- Paramètres de facturation versionnés (devise, taxes, mentions, échéance, relances).
-- Délais de relance : en jours après l'échéance de la facture, dans l'ordre rappel ≤ préavis ≤ limitation ≤ suspension ;
-- délai contractuel de suppression (JUR-07) : en jours après la suspension, jamais appliqué ici (aucune suppression).
CREATE TABLE parametres_facturation (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  version integer NOT NULL UNIQUE CHECK (version >= 1),
  devise text NOT NULL,
  decimales smallint NOT NULL CHECK (decimales BETWEEN 0 AND 3),
  taxes jsonb NOT NULL CHECK (jsonb_typeof(taxes) = 'array' AND jsonb_array_length(taxes) <= 10
    AND NOT jsonb_path_exists(taxes, '$[*] ? (!(exists(@.taux_pb) && exists(@.code) && @.taux_pb.type() == "number" && @.code.type() == "string" && @.taux_pb >= 0 && @.taux_pb <= 10000 && @.code like_regex "^[A-Z0-9_]{1,16}$"))')),
  mentions jsonb NOT NULL CHECK (jsonb_typeof(mentions) = 'array' AND jsonb_array_length(mentions) <= 20),
  echeance_jours smallint NOT NULL CHECK (echeance_jours BETWEEN 0 AND 365),
  rappel_jours smallint NOT NULL CHECK (rappel_jours BETWEEN 0 AND 365),
  preavis_jours smallint NOT NULL CHECK (preavis_jours BETWEEN 0 AND 365),
  limitation_jours smallint NOT NULL CHECK (limitation_jours BETWEEN 0 AND 365),
  suspension_jours smallint NOT NULL CHECK (suspension_jours BETWEEN 0 AND 365),
  suppression_jours integer NOT NULL CHECK (suppression_jours BETWEEN 0 AND 3650),
  cree_par text NOT NULL CHECK (length(cree_par) BETWEEN 1 AND 200),
  effet_le timestamptz NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT parametres_facturation_ordre CHECK (rappel_jours <= preavis_jours AND preavis_jours <= limitation_jours
    AND limitation_jours <= suspension_jours AND suppression_jours >= 1)
);
CREATE TRIGGER parametres_facturation_creation BEFORE INSERT ON parametres_facturation FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER parametres_facturation_immuable BEFORE UPDATE ON parametres_facturation FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER parametres_facturation_logique BEFORE DELETE ON parametres_facturation FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER parametres_facturation_sans_vidage BEFORE TRUNCATE ON parametres_facturation FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
ALTER TABLE parametres_facturation ADD CONSTRAINT parametres_facturation_sans_secret
  CHECK (sans_secret(jsonb_build_array(devise, cree_par)) AND sans_secret(taxes) AND sans_secret(mentions)
    AND devise ~ '^[A-Z]{3}$') NOT VALID;
ALTER TABLE parametres_facturation VALIDATE CONSTRAINT parametres_facturation_sans_secret;

-- Plans tarifaires par classe de service (§8.5) : une version publiée est figée ; ses prix sont posés à sa création.
CREATE TABLE plans_tarifaires (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  classe text NOT NULL CHECK (classe IN ('statique', 'bronze', 'argent', 'or')),
  version integer NOT NULL CHECK (version >= 1),
  libelle text NOT NULL,
  effet_le timestamptz NOT NULL,
  cree_par text NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plans_tarifaires_unicite UNIQUE (classe, version)
);
CREATE INDEX plans_tarifaires_effet ON plans_tarifaires (classe, effet_le DESC);
CREATE TRIGGER plans_tarifaires_creation BEFORE INSERT ON plans_tarifaires FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER plans_tarifaires_immuable BEFORE UPDATE ON plans_tarifaires FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER plans_tarifaires_logique BEFORE DELETE ON plans_tarifaires FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER plans_tarifaires_sans_vidage BEFORE TRUNCATE ON plans_tarifaires FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
ALTER TABLE plans_tarifaires ADD CONSTRAINT plans_tarifaires_sans_secret
  CHECK (sans_secret(jsonb_build_array(libelle, cree_par)) AND length(libelle) BETWEEN 1 AND 200 AND length(cree_par) BETWEEN 1 AND 200) NOT VALID;
ALTER TABLE plans_tarifaires VALIDATE CONSTRAINT plans_tarifaires_sans_secret;

-- Prix par ressource, en millionièmes d'unité monétaire par unité de facturation :
--   processeur : par cœur moyen et par mois ; mémoire, stockage : par Gio moyen et par mois ; trafic : par Gio ;
--   sauvegardes : par Gio et par mois (volume de sauvegarde : NON MESURÉ à ce jour, voir docs/exploitation/facturation.md).
CREATE TABLE plans_tarifaires_prix (
  plan_id uuid NOT NULL REFERENCES plans_tarifaires (id),
  ressource text NOT NULL CHECK (ressource IN ('processeur', 'memoire', 'stockage', 'trafic', 'sauvegardes')),
  unite text NOT NULL CHECK (unite IN ('coeur_mois', 'gio_mois', 'gio')),
  prix_micro bigint NOT NULL CHECK (prix_micro >= 0 AND prix_micro <= 1000000000000),
  PRIMARY KEY (plan_id, ressource),
  CONSTRAINT plans_tarifaires_prix_unite CHECK ((ressource = 'processeur' AND unite = 'coeur_mois')
    OR (ressource = 'trafic' AND unite = 'gio') OR (ressource IN ('memoire', 'stockage', 'sauvegardes') AND unite = 'gio_mois'))
);
CREATE TRIGGER plans_tarifaires_prix_meme_transaction BEFORE INSERT ON plans_tarifaires_prix FOR EACH ROW
  EXECUTE FUNCTION facturation_enfant_meme_transaction('plans_tarifaires', 'plan_id');
CREATE TRIGGER plans_tarifaires_prix_immuable BEFORE UPDATE ON plans_tarifaires_prix FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER plans_tarifaires_prix_logique BEFORE DELETE ON plans_tarifaires_prix FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER plans_tarifaires_prix_sans_vidage BEFORE TRUNCATE ON plans_tarifaires_prix FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

GRANT SELECT, INSERT ON parametres_facturation, plans_tarifaires, plans_tarifaires_prix TO souverain_app;
