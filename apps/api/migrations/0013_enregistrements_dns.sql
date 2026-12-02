-- 0013 — sous-domaines, enregistrements et transferts (T2-01 : DNS-01, DNS-07 à DNS-10). Tables nouvelles
-- seulement (ENG-09). E-21 §4 : les enregistrements sont écrits en transaction SÉRIALISABLE, avec contrôle
-- de l'exclusivité CNAME et des boucles — les contrôles qui portent sur PLUSIEURS lignes ne peuvent pas être
-- de simples CHECK, qui ne voient qu'une ligne.

-- DNS-08 : quota de sous-domaines par nom, paramétrable comme les durées (DNS-05). Table à part :
-- parametres_registre porte des intervalles, un quota est un nombre.
CREATE TABLE quotas_registre (
  cle text PRIMARY KEY CHECK (cle ~ '^[a-z][a-z0-9_]{2,40}$'),
  valeur integer NOT NULL CHECK (valeur > 0),
  modifie_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT quotas_registre_sans_secret CHECK (sans_secret(to_jsonb(cle)))
);
INSERT INTO quotas_registre (cle, valeur) VALUES ('sous_domaines', 500);

CREATE TABLE enregistrements_dns (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  nom_id uuid NOT NULL REFERENCES noms (id),
  -- Apex : chaîne vide. Sinon une suite d'étiquettes, chacune conforme à la grammaire (E-21).
  sous_domaine text NOT NULL DEFAULT '' CHECK (
    sous_domaine = '' OR sous_domaine ~ '^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?(\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?)*$'),
  -- DNS-08 : SOA et NS sont gérés par la plateforme, donc absents de cette énumération.
  type text NOT NULL CHECK (type IN ('A', 'AAAA', 'CNAME', 'MX', 'TXT')),
  valeur text NOT NULL CHECK (length(valeur) BETWEEN 1 AND 2048),
  priorite integer CHECK (priorite IS NULL OR priorite BETWEEN 0 AND 65535),
  -- DNS-09 : durée de vie entre 30 s et 86 400 s.
  ttl integer NOT NULL DEFAULT 300 CHECK (ttl BETWEEN 30 AND 86400),
  version bigint NOT NULL DEFAULT 1,
  cree_le timestamptz NOT NULL DEFAULT now(),
  -- DNS-09, ce qui se contrôle sur UNE ligne :
  --  - un CNAME n'est jamais à l'apex ;
  --  - une adresse A est une IPv4 valide, une adresse AAAA une IPv6 valide (cast inet, refus sinon) ;
  --  - un MX pointe vers un NOM, jamais vers une adresse, et porte une priorité.
  CONSTRAINT enr_cname_hors_apex CHECK (NOT (type = 'CNAME' AND sous_domaine = '')),
  CONSTRAINT enr_adresse_valide CHECK (
    type NOT IN ('A', 'AAAA')
    OR (type = 'A' AND valeur ~ '^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$')
    OR (type = 'AAAA' AND valeur ~ '^[0-9a-f:]{2,45}$' AND valeur ~ ':')),
  CONSTRAINT enr_mx_vers_un_nom CHECK (
    type <> 'MX'
    OR (priorite IS NOT NULL
        AND valeur ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+\.?$'
        AND valeur !~ '^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$')),
  CONSTRAINT enr_priorite_mx_seulement CHECK (type = 'MX' OR priorite IS NULL),
  CONSTRAINT enr_sans_secret CHECK (sans_secret(jsonb_build_array(sous_domaine, type, valeur)))
);
-- Un seul CNAME par sous-domaine : garanti par la BASE, pas par une lecture préalable.
CREATE UNIQUE INDEX enr_cname_unique ON enregistrements_dns (nom_id, sous_domaine) WHERE type = 'CNAME';
CREATE INDEX enr_par_nom ON enregistrements_dns (nom_id, sous_domaine);

-- DNS-09, ce qui porte sur PLUSIEURS lignes : exclusivité du CNAME, absence de boucle, quota. Le contrôle
-- lit d'autres lignes : il n'est sûr que si la transaction est SÉRIALISABLE (E-21 §4). Le domaine écrit donc
-- en SERIALIZABLE et reprend sur erreur de sérialisation ; sous READ COMMITTED, deux écritures concurrentes
-- pourraient se croiser, et un essai de 1 000 écritures concurrentes le vérifie.
CREATE OR REPLACE FUNCTION controler_enregistrement() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  autres integer;
  quota integer;
  fqdn text;
BEGIN
  -- Exclusivité du CNAME : seul sur son sous-domaine, dans les deux sens.
  IF NEW.type = 'CNAME' THEN
    SELECT count(*) INTO autres FROM enregistrements_dns e
      WHERE e.nom_id = NEW.nom_id AND e.sous_domaine = NEW.sous_domaine AND e.id <> NEW.id;
    IF autres > 0 THEN
      RAISE EXCEPTION 'CNAME exclusif : % porte déjà % enregistrement(s)', NEW.sous_domaine, autres
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSE
    SELECT count(*) INTO autres FROM enregistrements_dns e
      WHERE e.nom_id = NEW.nom_id AND e.sous_domaine = NEW.sous_domaine AND e.type = 'CNAME' AND e.id <> NEW.id;
    IF autres > 0 THEN
      RAISE EXCEPTION 'un CNAME existe déjà sur %, aucun autre enregistrement n''y est admis', NEW.sous_domaine
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  -- Aucune boucle : un CNAME ou un MX ne désigne ni son propre nom complet, ni un sous-domaine qui le
  -- désigne en retour (cycle à deux, le cas que produisent deux écritures concurrentes).
  IF NEW.type IN ('CNAME', 'MX') THEN
    SELECT CASE WHEN NEW.sous_domaine = '' THEN n.etiquette || '.' || x.nom
                ELSE NEW.sous_domaine || '.' || n.etiquette || '.' || x.nom END
      INTO fqdn
      FROM noms n JOIN extensions x ON x.id = n.extension_id WHERE n.id = NEW.nom_id;
    IF rtrim(NEW.valeur, '.') = fqdn THEN
      RAISE EXCEPTION 'boucle : % se désigne lui-même', fqdn USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    SELECT count(*) INTO autres FROM enregistrements_dns e
      JOIN noms n2 ON n2.id = e.nom_id JOIN extensions x2 ON x2.id = n2.extension_id
     WHERE e.type = 'CNAME' AND e.id <> NEW.id
       AND rtrim(NEW.valeur, '.') = CASE WHEN e.sous_domaine = '' THEN n2.etiquette || '.' || x2.nom
                                         ELSE e.sous_domaine || '.' || n2.etiquette || '.' || x2.nom END
       AND rtrim(e.valeur, '.') = fqdn;
    IF autres > 0 THEN
      RAISE EXCEPTION 'boucle : % et % se désignent mutuellement', fqdn, NEW.valeur
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  -- DNS-08 : sous-domaines illimités DANS LA LIMITE d'un quota, paramétrable.
  SELECT valeur INTO quota FROM quotas_registre WHERE cle = 'sous_domaines';
  SELECT count(DISTINCT e.sous_domaine) INTO autres FROM enregistrements_dns e
    WHERE e.nom_id = NEW.nom_id AND e.sous_domaine <> NEW.sous_domaine;
  IF autres + 1 > quota THEN
    RAISE EXCEPTION 'quota de sous-domaines atteint (%)', quota USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER enr_controles AFTER INSERT OR UPDATE ON enregistrements_dns
  FOR EACH ROW EXECUTE FUNCTION controler_enregistrement();
CREATE TRIGGER enr_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON enregistrements_dns
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();

-- DNS-07 : un transfert exige l'accord des DEUX parties, ou un acte MOTIVÉ du super-administrateur.
CREATE TABLE transferts_noms (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  nom_id uuid NOT NULL REFERENCES noms (id),
  de_titulaire_id uuid NOT NULL REFERENCES organisations (id),
  vers_titulaire_id uuid NOT NULL REFERENCES organisations (id),
  etat text NOT NULL DEFAULT 'DEMANDE' CHECK (etat IN ('DEMANDE', 'ACCEPTE', 'REFUSE', 'EXPIRE', 'OFFICE')),
  -- Un acte d'office n'existe pas sans motif écrit : la contrainte l'impose, pas une consigne.
  motif text CHECK (motif IS NULL OR length(motif) BETWEEN 10 AND 500),
  demande_le timestamptz NOT NULL DEFAULT now(),
  tranche_le timestamptz,
  CONSTRAINT transfert_parties_distinctes CHECK (de_titulaire_id <> vers_titulaire_id),
  CONSTRAINT transfert_office_motive CHECK (etat <> 'OFFICE' OR motif IS NOT NULL),
  CONSTRAINT transferts_sans_secret CHECK (sans_secret(jsonb_build_array(etat, motif)))
);
CREATE UNIQUE INDEX transfert_un_seul_en_cours ON transferts_noms (nom_id) WHERE etat = 'DEMANDE';
CREATE TRIGGER transferts_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON transferts_noms
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();

-- DNS-01 : la liste des extensions est une donnée de CONFIGURATION, chargée et tracée par son empreinte ;
-- aucune extension n'est codée en dur (un essai parcourt le code produit).
CREATE TABLE configuration_extensions (
  unique_ligne boolean PRIMARY KEY DEFAULT true CHECK (unique_ligne),
  empreinte text NOT NULL CHECK (empreinte ~ '^[0-9a-f]{64}$'),
  charge_le timestamptz NOT NULL DEFAULT now(),
  charge_par text NOT NULL CHECK (length(charge_par) BETWEEN 1 AND 200),
  CONSTRAINT configuration_extensions_sans_secret CHECK (sans_secret(to_jsonb(charge_par)))
);

GRANT SELECT, INSERT, UPDATE ON enregistrements_dns, transferts_noms TO souverain_app;
GRANT SELECT, INSERT, UPDATE ON configuration_extensions TO souverain_app;
GRANT SELECT, UPDATE ON quotas_registre TO souverain_app;
GRANT DELETE ON enregistrements_dns TO souverain_app;
