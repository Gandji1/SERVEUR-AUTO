-- 0038 — T2-01 / T2-03 : corrections après la seconde vérification indépendante (migrations commitées non modifiées).
--
-- 1. DNS-07 : un transfert TRANCHÉ est définitif, et ne se tranche que depuis DEMANDE, dans le délai et tant que le nom
--    est bien « en attente » chez son titulaire d'origine. Sans cela, un tiers pouvait « refuser » un transfert expiré
--    (historique réécrit : REFUSE) ou faire annuler un transfert en cours d'autres parties. Le code applicatif
--    (noms.ts) fait les mêmes contrôles ; la base les tient aussi contre une écriture directe.
-- 2. DNS-19 : les signalements (imitation, page dont le bandeau ne peut être maintenu, relais) sont enregistrés en
--    base ; `recu_le` est l'horodatage d'ENREGISTREMENT par la base (default now(), non fourni par l'appelant), sur
--    lequel se mesure le délai de 24 h de la suspension (EXP-02, E-07 §4).

CREATE FUNCTION transfert_transition() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n record;
BEGIN
  IF OLD.etat <> 'DEMANDE' THEN
    RAISE EXCEPTION 'transfert déjà tranché (%) : définitif', OLD.etat USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.nom_id IS DISTINCT FROM OLD.nom_id OR NEW.de_titulaire_id IS DISTINCT FROM OLD.de_titulaire_id
     OR NEW.vers_titulaire_id IS DISTINCT FROM OLD.vers_titulaire_id OR NEW.demande_le IS DISTINCT FROM OLD.demande_le
     OR NEW.echeance_origine IS DISTINCT FROM OLD.echeance_origine THEN
    RAISE EXCEPTION 'un transfert ne change ni de nom, ni de parties, ni de date de demande' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.etat NOT IN ('DEMANDE', 'ACCEPTE', 'REFUSE', 'EXPIRE') THEN
    RAISE EXCEPTION 'issue de transfert invalide : %', NEW.etat USING ERRCODE = 'check_violation';
  END IF;
  -- Acceptation ou refus : le nom est en attente de CE transfert, chez le cédant, et le délai n'est pas échu.
  -- L'expiration (EXPIRE) est posée par le réconciliateur après le retour du nom : elle n'est pas soumise au délai.
  IF NEW.etat IN ('ACCEPTE', 'REFUSE') THEN
    SELECT etat, titulaire_id, echeance INTO n FROM noms WHERE id = OLD.nom_id;
    IF n.etat IS DISTINCT FROM 'TRANSFERT_EN_ATTENTE' OR n.titulaire_id IS DISTINCT FROM OLD.de_titulaire_id THEN
      RAISE EXCEPTION 'le nom n''est pas en attente de ce transfert' USING ERRCODE = 'check_violation';
    END IF;
    IF n.echeance IS NULL OR n.echeance <= now() THEN
      RAISE EXCEPTION 'délai du transfert dépassé : il expire, il ne se tranche plus' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER transferts_transition BEFORE UPDATE ON transferts_noms
  FOR EACH ROW EXECUTE FUNCTION transfert_transition();

CREATE TABLE signalements_noms (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  nom_id uuid NOT NULL REFERENCES noms (id),
  -- visiteur : formulaire public (EXP-02, T5-02) ; page : balise du bandeau ; relais : constat du relais N0 (T4-02).
  source text NOT NULL CHECK (source IN ('visiteur', 'page', 'relais')),
  motif text NOT NULL CHECK (motif IN ('IMITATION', 'BANDEAU_MASQUE', 'SERVICE_WORKER', 'SANDBOX', 'AUTRE')),
  detail text CHECK (detail IS NULL OR length(detail) <= 500),
  recu_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT signalements_noms_sans_secret CHECK (sans_secret(jsonb_build_array(source, motif, detail)))
);
CREATE INDEX signalements_noms_nom ON signalements_noms (nom_id, recu_le DESC);
CREATE TRIGGER signalements_noms_ecriture_region BEFORE INSERT OR UPDATE OR DELETE ON signalements_noms
  FOR EACH ROW EXECUTE FUNCTION registre_en_ecriture();
-- Ajout seulement, sans `recu_le` ni `id` fournis : l'application ne choisit pas l'horodatage ni ne modifie un signalement.
GRANT SELECT ON signalements_noms TO souverain_app;
GRANT INSERT (nom_id, source, motif, detail) ON signalements_noms TO souverain_app;
