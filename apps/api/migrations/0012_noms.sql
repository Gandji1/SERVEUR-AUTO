-- 0012 — registre des noms (T2-01 : CLU-02, DNS-03 à DNS-06). Tables nouvelles seulement (ENG-09).
-- L'état d'un nom suit la machine contracts/machines/nom.json, avec un événement à chaque version (ADM-13).
-- Les durées de la machine sont REPRISES ici en paramètres modifiables (DNS-05) : la machine donne la valeur
-- par défaut, le registre la lit, et un changement est journalisé comme toute écriture.

-- DNS-05 : durées paramétrables du registre, une ligne par paramètre, valeur en intervalle.
CREATE TABLE parametres_registre (
  cle text PRIMARY KEY CHECK (cle ~ '^[a-z][a-z0-9_]{2,40}$'),
  valeur interval NOT NULL CHECK (valeur > interval '0'),
  version bigint NOT NULL DEFAULT 1,
  modifie_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT parametres_registre_sans_secret CHECK (sans_secret(to_jsonb(cle)))
);
-- Valeurs par défaut, identiques aux durées de contracts/machines/nom.json (un essai le vérifie).
INSERT INTO parametres_registre (cle, valeur) VALUES
  ('duree_reservation', interval 'P3D'),
  ('duree_active', interval 'P1Y'),
  ('duree_expiration_proche', interval 'P30D'),
  ('duree_grace', interval 'P30D'),
  ('duree_retention', interval 'P30D'),
  ('duree_quarantaine', interval 'P30D'),
  ('duree_transfert', interval 'P7D'),
  ('duree_blocage', interval 'P12M');

CREATE TABLE noms (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  -- DNS-03 : l'unicité d'un nom dans l'écosystème est garantie par la BASE, jamais par le code appelant.
  etiquette text NOT NULL CHECK (etiquette ~ '^(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9]|-(?!-)){0,61}[a-z0-9]$'),
  extension_id uuid NOT NULL REFERENCES extensions (id),
  etat text NOT NULL DEFAULT 'RESERVE' CHECK (etat IN ('DISPONIBLE', 'RESERVE', 'ACTIF', 'EXPIRATION_PROCHE',
    'GRACE', 'RETENTION', 'QUARANTAINE', 'SUSPENDU', 'GRACE_SUSPENDUE', 'TRANSFERT_EN_ATTENTE', 'BLOQUE')),
  -- Titulaire : absent tant que le nom n'est que réservé ; exigé dès l'attribution (contrainte ci-dessous).
  titulaire_id uuid REFERENCES organisations (id),
  -- E-15 : la génération change à chaque attribution et à chaque transfert ; un accès émis pour la génération
  -- précédente ne vaut plus rien, ce qui empêche la reprise d'un nom expiré ou transféré.
  generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
  -- Échéance de l'état courant : fin de réservation, d'activité, de grâce, de rétention, de transfert…
  echeance timestamptz,
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT noms_unicite UNIQUE (etiquette, extension_id),
  CONSTRAINT noms_titulaire_si_attribue CHECK (
    etat IN ('DISPONIBLE', 'RESERVE', 'QUARANTAINE') OR titulaire_id IS NOT NULL),
  CONSTRAINT noms_generation_si_attribue CHECK (
    etat IN ('DISPONIBLE', 'RESERVE', 'QUARANTAINE') OR generation >= 1),
  CONSTRAINT noms_sans_secret CHECK (sans_secret(to_jsonb(etiquette)))
);
CREATE INDEX noms_titulaire ON noms (titulaire_id) WHERE titulaire_id IS NOT NULL;
CREATE INDEX noms_echeance ON noms (echeance) WHERE echeance IS NOT NULL;

-- DNS-05 : chaque transition est horodatée, attribuée à un auteur et journalisée. Le journal d'audit scellé
-- porte déjà l'auteur ; cette table porte l'HISTOIRE DU NOM, lisible par son titulaire.
CREATE TABLE journal_noms (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  nom_id uuid NOT NULL REFERENCES noms (id),
  evenement text NOT NULL CHECK (evenement ~ '^[a-z_]{3,40}$'),
  etat_avant text NOT NULL,
  etat_apres text NOT NULL,
  auteur text NOT NULL CHECK (length(auteur) BETWEEN 1 AND 200),
  motif text CHECK (motif IS NULL OR length(motif) BETWEEN 1 AND 500),
  date timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT journal_noms_etats CHECK (
    etat_avant IN ('DISPONIBLE', 'RESERVE', 'ACTIF', 'EXPIRATION_PROCHE', 'GRACE', 'RETENTION', 'QUARANTAINE',
      'SUSPENDU', 'GRACE_SUSPENDUE', 'TRANSFERT_EN_ATTENTE', 'BLOQUE')
    AND etat_apres IN ('DISPONIBLE', 'RESERVE', 'ACTIF', 'EXPIRATION_PROCHE', 'GRACE', 'RETENTION', 'QUARANTAINE',
      'SUSPENDU', 'GRACE_SUSPENDUE', 'TRANSFERT_EN_ATTENTE', 'BLOQUE')),
  CONSTRAINT journal_noms_sans_secret CHECK (sans_secret(jsonb_build_array(evenement, auteur, motif)))
);
CREATE INDEX journal_noms_nom ON journal_noms (nom_id, date DESC);

-- CLU-02 : la région mère porte l'unique instance EN ÉCRITURE du registre ; les autres en conservent une copie
-- asynchrone, en lecture seule. La région d'écriture est une donnée du registre lui-même : une copie lue par
-- une autre région porte la même valeur, donc une écriture tentée hors de la région mère est refusée par la
-- base, et pas seulement par le code (un essai coupe la vérification applicative pour s'en assurer).
CREATE TABLE registre_region (
  unique_ligne boolean PRIMARY KEY DEFAULT true CHECK (unique_ligne),
  region_ecriture text NOT NULL CHECK (region_ecriture ~ '^[a-z0-9-]{1,63}$'),
  modifie_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT registre_region_sans_secret CHECK (sans_secret(to_jsonb(region_ecriture)))
);
INSERT INTO registre_region (region_ecriture) VALUES ('mere');

-- La région locale est un réglage de l'instance, posé au démarrage (SET souverain.region = '…').
CREATE OR REPLACE FUNCTION region_locale() RETURNS text LANGUAGE sql STABLE
  SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(nullif(current_setting('souverain.region', true), ''), 'mere')
$$;

CREATE OR REPLACE FUNCTION registre_en_ecriture() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  mere text;
BEGIN
  SELECT region_ecriture INTO mere FROM registre_region;
  IF region_locale() <> mere THEN
    RAISE EXCEPTION 'registre en lecture seule hors de la région d''écriture (%), région locale %', mere,
      region_locale() USING ERRCODE = 'read_only_sql_transaction';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER noms_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON noms
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();
CREATE TRIGGER journal_noms_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON journal_noms
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();

GRANT SELECT, INSERT, UPDATE ON noms, journal_noms TO souverain_app;
GRANT SELECT ON parametres_registre, registre_region TO souverain_app;
GRANT UPDATE ON parametres_registre TO souverain_app;
