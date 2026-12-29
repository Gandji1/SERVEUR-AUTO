-- 0098 — paiements enregistrés à la main, annulations, relances (FIN-03, FIN-04). Tables nouvelles seulement (ENG-09).
-- Un paiement ne se modifie jamais : une erreur de saisie s'annule (ligne d'annulation, motif), puis se ressaisit.
-- Le plafond (paiements nets ≤ facture − avoirs) est contrôlé sous le même verrou consultatif que les avoirs.
-- FIN-04 : aucun connecteur de prestataire ici (point d'extension désactivé par défaut, domaine/facturation-paiements.ts).

CREATE TABLE paiements (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  facture_id uuid NOT NULL,
  organisation_id uuid NOT NULL,
  montant bigint NOT NULL CHECK (montant > 0),
  mode text NOT NULL CHECK (mode IN ('virement', 'paiement_mobile', 'especes', 'autre')),
  reference text NOT NULL,
  recu_le date NOT NULL,
  enregistre_par text NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT paiements_facture FOREIGN KEY (facture_id, organisation_id) REFERENCES factures (id, organisation_id),
  -- Une même opération bancaire n'est saisie qu'une fois.
  CONSTRAINT paiements_reference_unique UNIQUE (facture_id, mode, reference)
);
CREATE INDEX paiements_facture ON paiements (facture_id);
ALTER TABLE paiements ADD CONSTRAINT paiements_sans_secret
  CHECK (sans_secret(jsonb_build_array(reference, enregistre_par)) AND length(reference) BETWEEN 1 AND 120
    AND length(enregistre_par) BETWEEN 1 AND 200) NOT VALID;
ALTER TABLE paiements VALIDATE CONSTRAINT paiements_sans_secret;

CREATE TABLE paiements_annulations (
  paiement_id uuid PRIMARY KEY REFERENCES paiements (id),
  motif text NOT NULL,
  annule_par text NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE paiements_annulations ADD CONSTRAINT paiements_annulations_sans_secret
  CHECK (sans_secret(jsonb_build_array(motif, annule_par)) AND length(motif) BETWEEN 1 AND 500
    AND length(annule_par) BETWEEN 1 AND 200) NOT VALID;
ALTER TABLE paiements_annulations VALIDATE CONSTRAINT paiements_annulations_sans_secret;

CREATE FUNCTION facturation_paiement_plafonne() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  f public.factures%ROWTYPE;
  credite bigint;
  paye bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('facture:' || NEW.facture_id::text, 0));
  SELECT * INTO f FROM public.factures WHERE id = NEW.facture_id;
  SELECT coalesce(sum(total_ttc), 0) INTO credite FROM public.avoirs WHERE facture_id = NEW.facture_id;
  SELECT coalesce(sum(p.montant), 0) INTO paye FROM public.paiements p
   WHERE p.facture_id = NEW.facture_id AND NOT EXISTS (SELECT 1 FROM public.paiements_annulations a WHERE a.paiement_id = p.id);
  IF paye + NEW.montant > f.total_ttc - credite THEN
    RAISE EXCEPTION 'FIN-04 : le paiement dépasserait le solde de la facture % (facture %, avoirs %, déjà payé %, saisi %)',
      f.numero_texte, f.total_ttc, credite, paye, NEW.montant USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER paiements_1_creation BEFORE INSERT ON paiements FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER paiements_2_plafond BEFORE INSERT ON paiements FOR EACH ROW EXECUTE FUNCTION facturation_paiement_plafonne();
CREATE TRIGGER paiements_immuable BEFORE UPDATE ON paiements FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER paiements_logique BEFORE DELETE ON paiements FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER paiements_sans_vidage BEFORE TRUNCATE ON paiements FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER paiements_annulations_creation BEFORE INSERT ON paiements_annulations FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('cree_le');
CREATE TRIGGER paiements_annulations_immuable BEFORE UPDATE ON paiements_annulations FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER paiements_annulations_logique BEFORE DELETE ON paiements_annulations FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER paiements_annulations_sans_vidage BEFORE TRUNCATE ON paiements_annulations FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

-- FIN-03 : une relance par facture et par étape (UNIQUE : rejouable, INV-07). `effet` dit ce qui a réellement été fait :
-- « enregistree » (à notifier : aucune messagerie n'est livrée avant T5-03), « suspension_appliquee » (ADM-08),
-- « suspension_deja_en_cours » (organisation déjà suspendue), « limitation_non_disponible » (aucun mécanisme de limitation).
CREATE TABLE relances (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (coalesce(uuid_extract_version(id), 0) = 7),
  facture_id uuid NOT NULL REFERENCES factures (id),
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  etape text NOT NULL CHECK (etape IN ('rappel', 'preavis', 'limitation', 'suspension')),
  due_le timestamptz NOT NULL,
  -- Instant de l'évaluation (horloge du plan de contrôle) : une étape n'est franchie qu'après l'intervalle prévu depuis
  -- l'étape précédente RÉELLEMENT enregistrée, jamais d'un coup après une longue interruption.
  evalue_le timestamptz NOT NULL,
  effet text NOT NULL CHECK (effet IN ('enregistree', 'suspension_appliquee', 'suspension_deja_en_cours', 'limitation_non_disponible')),
  cree_le timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT relances_unicite UNIQUE (facture_id, etape)
);
CREATE TRIGGER relances_creation BEFORE INSERT ON relances FOR EACH ROW EXECUTE FUNCTION identite_a_la_creation('id', 'cree_le');
CREATE TRIGGER relances_immuable BEFORE UPDATE ON relances FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER relances_logique BEFORE DELETE ON relances FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();
CREATE TRIGGER relances_sans_vidage BEFORE TRUNCATE ON relances FOR EACH STATEMENT EXECUTE FUNCTION facturation_interdire_modification();

GRANT SELECT, INSERT ON paiements, paiements_annulations, relances TO souverain_app;
