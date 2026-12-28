-- 0047 — BAK-01, BAK-02, BAK-04, BAK-07, BAK-08 (T3-03) : catalogue des sauvegardes. Tables nouvelles seulement
-- (ENG-09). Le catalogue ne porte AUCUN contenu ni clé : il décrit des objets déjà chiffrés (BAK-04) déposés au
-- site de sauvegarde (clé de dépôt, sommes de contrôle). Ajout seul, sauf la fin de vie d'une sauvegarde
-- (EN_COURS vers REUSSIE ou ECHEC ; REUSSIE vers EXPIREE), imposée par un déclencheur.

-- Une sauvegarde = un sujet à une date. Sujet : une application, ou une donnée de la plateforme (BAK-08).
CREATE TABLE sauvegardes (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  sujet text NOT NULL CHECK (sujet ~ '^(application:[0-9a-f-]{36}|plateforme:(supervision|registre-images))$'),
  application_id uuid REFERENCES applications (id),
  declencheur text NOT NULL CHECK (declencheur IN ('automatique', 'manuelle', 'pre_migration', 'finale')),
  -- Sauvegarde complète de référence (BAK-01) : au plus une semaine entre deux.
  reference boolean NOT NULL DEFAULT false,
  -- Jour UTC planifié : une seule sauvegarde automatique non échouée par sujet et par jour (INV-07).
  jour date,
  etat text NOT NULL DEFAULT 'EN_COURS' CHECK (etat IN ('EN_COURS', 'REUSSIE', 'ECHEC', 'EXPIREE')),
  erreur_code text CHECK (erreur_code IS NULL OR erreur_code ~ '^[A-Z][A-Z0-9_]{2,60}$'),
  auteur text NOT NULL CHECK (length(auteur) BETWEEN 1 AND 200),
  debut timestamptz NOT NULL,
  fin timestamptz,
  retention_jusqu_a timestamptz,
  -- Purge demandée au site de sauvegarde (BAK-05) : la grappe ne détruit jamais un objet sauvegardé.
  expiree_le timestamptz,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sauvegardes_sujet_application CHECK ((sujet LIKE 'application:%') = (application_id IS NOT NULL)),
  CONSTRAINT sauvegardes_fin_ordonnee CHECK (fin IS NULL OR fin >= debut),
  CONSTRAINT sauvegardes_reussie_complete CHECK (etat NOT IN ('REUSSIE', 'EXPIREE') OR (fin IS NOT NULL AND retention_jusqu_a IS NOT NULL)),
  CONSTRAINT sauvegardes_echec_motivee CHECK (etat <> 'ECHEC' OR erreur_code IS NOT NULL),
  CONSTRAINT sauvegardes_expiree_datee CHECK ((etat = 'EXPIREE') = (expiree_le IS NOT NULL)),
  CONSTRAINT sauvegardes_automatique_jour CHECK ((declencheur = 'automatique') = (jour IS NOT NULL)),
  CONSTRAINT sauvegardes_sans_secret CHECK (sans_secret(jsonb_build_array(sujet, auteur, erreur_code)))
);
CREATE UNIQUE INDEX sauvegardes_une_par_jour ON sauvegardes (sujet, jour) WHERE declencheur = 'automatique' AND etat <> 'ECHEC';
CREATE INDEX sauvegardes_sujet ON sauvegardes (sujet, debut DESC);

-- Fin de vie imposée par la base : ni retour en arrière, ni réécriture d'une sauvegarde terminée.
CREATE FUNCTION sauvegardes_transition() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.sujet IS DISTINCT FROM OLD.sujet OR NEW.application_id IS DISTINCT FROM OLD.application_id
     OR NEW.declencheur IS DISTINCT FROM OLD.declencheur OR NEW.jour IS DISTINCT FROM OLD.jour OR NEW.debut IS DISTINCT FROM OLD.debut
     OR NEW.auteur IS DISTINCT FROM OLD.auteur OR NEW.cree_le IS DISTINCT FROM OLD.cree_le THEN
    RAISE EXCEPTION 'BAK : identité d''une sauvegarde immuable' USING ERRCODE = '42501';
  END IF;
  IF OLD.etat = 'EN_COURS' AND NEW.etat IN ('REUSSIE', 'ECHEC') THEN RETURN NEW; END IF;
  IF OLD.etat = 'REUSSIE' AND NEW.etat = 'EXPIREE' AND NEW.fin IS NOT DISTINCT FROM OLD.fin
     AND NEW.retention_jusqu_a IS NOT DISTINCT FROM OLD.retention_jusqu_a AND NEW.reference IS NOT DISTINCT FROM OLD.reference THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'BAK : transition % vers % refusée', OLD.etat, NEW.etat USING ERRCODE = '42501';
END $$;
CREATE TRIGGER sauvegardes_transition BEFORE UPDATE ON sauvegardes FOR EACH ROW EXECUTE FUNCTION sauvegardes_transition();
CREATE TRIGGER sauvegardes_logique BEFORE DELETE ON sauvegardes FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER sauvegardes_sans_vidage BEFORE TRUNCATE ON sauvegardes FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- Les objets d'une sauvegarde (une base, un dossier de configuration…), chiffrés AVANT le dépôt (BAK-04) :
-- somme du clair (contrôle de restauration) et somme du chiffré (contrôle d'intégrité sans la clé).
CREATE TABLE elements_sauvegarde (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  sauvegarde_id uuid NOT NULL REFERENCES sauvegardes (id),
  nature text NOT NULL CHECK (nature IN ('base-logique', 'base-physique', 'archive-dossier')),
  nom text NOT NULL CHECK (nom ~ '^[A-Za-z0-9_.-]{1,120}$'),
  cle_depot text NOT NULL UNIQUE CHECK (length(cle_depot) <= 300 AND cle_depot ~ '^[A-Za-z0-9_./-]+$' AND cle_depot !~ '\.\.'),
  taille_claire bigint NOT NULL CHECK (taille_claire >= 0),
  taille_chiffree bigint NOT NULL CHECK (taille_chiffree > 0),
  sha256_clair text NOT NULL CHECK (sha256_clair ~ '^[0-9a-f]{64}$'),
  sha256_chiffre text NOT NULL CHECK (sha256_chiffre ~ '^[0-9a-f]{64}$'),
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT elements_sauvegarde_unicite UNIQUE (sauvegarde_id, nom),
  CONSTRAINT elements_sauvegarde_sans_secret CHECK (sans_secret(jsonb_build_array(nom, cle_depot, sha256_clair, sha256_chiffre)))
);
CREATE TRIGGER elements_sauvegarde_logique BEFORE DELETE ON elements_sauvegarde FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER elements_sauvegarde_sans_vidage BEFORE TRUNCATE ON elements_sauvegarde FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- Journaux PostgreSQL archivés (WAL), chiffrés avant dépôt : la base de la restauration à un instant donné.
CREATE TABLE journaux_archives (
  grappe text NOT NULL CHECK (grappe ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  segment text NOT NULL CHECK (segment ~ '^[0-9A-F]{24}$'),
  produit_le timestamptz NOT NULL,
  archive_le timestamptz NOT NULL,
  cle_depot text NOT NULL UNIQUE CHECK (length(cle_depot) <= 300 AND cle_depot ~ '^[A-Za-z0-9_./-]+$' AND cle_depot !~ '\.\.'),
  taille_chiffree bigint NOT NULL CHECK (taille_chiffree > 0),
  sha256_clair text NOT NULL CHECK (sha256_clair ~ '^[0-9a-f]{64}$'),
  sha256_chiffre text NOT NULL CHECK (sha256_chiffre ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (grappe, segment),
  CONSTRAINT journaux_archives_sans_secret CHECK (sans_secret(jsonb_build_array(grappe, segment, cle_depot, sha256_clair, sha256_chiffre)))
);
CREATE INDEX journaux_archives_produit ON journaux_archives (grappe, produit_le);
CREATE TRIGGER journaux_archives_logique BEFORE DELETE ON journaux_archives FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER journaux_archives_sans_vidage BEFORE TRUNCATE ON journaux_archives FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- Vérifications d'intégrité (BAK-04) : une ligne par objet vérifié.
CREATE TABLE verifications_sauvegarde (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  objet_type text NOT NULL CHECK (objet_type IN ('element', 'journal')),
  objet_ref text NOT NULL CHECK (length(objet_ref) BETWEEN 1 AND 300),
  resultat text NOT NULL CHECK (resultat IN ('conforme', 'corrompu', 'absent')),
  profondeur text NOT NULL CHECK (profondeur IN ('somme', 'dechiffrement')),
  verifie_le timestamptz NOT NULL,
  CONSTRAINT verifications_sauvegarde_sans_secret CHECK (sans_secret(jsonb_build_array(objet_ref)))
);
CREATE INDEX verifications_sauvegarde_objet ON verifications_sauvegarde (objet_type, objet_ref, verifie_le DESC);
CREATE TRIGGER verifications_sauvegarde_logique BEFORE DELETE ON verifications_sauvegarde FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER verifications_sauvegarde_sans_vidage BEFORE TRUNCATE ON verifications_sauvegarde FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

-- Une alerte par incident (INV-07) : la tâche périodique peut être rejouée sans alerter deux fois.
CREATE TABLE alertes_sauvegarde (
  cle text PRIMARY KEY CHECK (length(cle) BETWEEN 1 AND 400),
  type text NOT NULL CHECK (type IN ('echec', 'absente', 'journaux_en_retard', 'integrite')),
  niveau text NOT NULL CHECK (niveau IN ('alerte', 'erreur')),
  alerte_le timestamptz NOT NULL,
  CONSTRAINT alertes_sauvegarde_sans_secret CHECK (sans_secret(jsonb_build_array(cle)))
);
CREATE TRIGGER alertes_sauvegarde_logique BEFORE DELETE ON alertes_sauvegarde FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER alertes_sauvegarde_sans_vidage BEFORE TRUNCATE ON alertes_sauvegarde FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();

GRANT SELECT, INSERT (sujet, application_id, declencheur, reference, jour, auteur, debut) ON sauvegardes TO souverain_app;
GRANT UPDATE (etat, erreur_code, fin, retention_jusqu_a, expiree_le) ON sauvegardes TO souverain_app;
GRANT SELECT, INSERT ON elements_sauvegarde, journaux_archives, verifications_sauvegarde, alertes_sauvegarde TO souverain_app;
