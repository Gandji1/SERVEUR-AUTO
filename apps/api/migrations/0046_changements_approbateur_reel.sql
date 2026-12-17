-- 0046 — approbation de changement : l'identité et le rôle de l'approbateur viennent de la base (T2-14 : EXP-06, ENG-10).
-- 0036 reste intacte (ENG-09). Jusqu'ici l'approbateur était un texte (« oidc:<sujet> ») posé par l'appelant et
-- role_approbateur un littéral : rien ne prouvait qu'un compte réel, actif, super-administrateur, l'avait posé. Même
-- modèle que 0040 pour les dérogations : l'appelant ne fournit que le compte (approbateur_id) ; la base lit le sujet,
-- vérifie le compte de la plateforme et son rôle ACTUEL (appartenances) et pose elle-même approuve_par et
-- role_approbateur. Le contrôle « demandeur ≠ approbateur » de 0036 (approbations_changement_garde) porte donc sur
-- l'identité lue en base, jamais sur un texte fourni.

-- Aucune approbation héritée n'est reconnue sans compte : rien n'est converti en silence (comme 0040).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM approbations_changement) THEN
    RAISE EXCEPTION '0046 : des approbations de changement existent sans compte identifié ; les traiter avant de migrer'
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

ALTER TABLE approbations_changement ADD COLUMN approbateur_id uuid REFERENCES utilisateurs (id);
ALTER TABLE approbations_changement ADD CONSTRAINT approbations_changement_identifiee
  CHECK (approbateur_id IS NOT NULL) NOT VALID;
ALTER TABLE approbations_changement VALIDATE CONSTRAINT approbations_changement_identifiee;

CREATE FUNCTION approbations_changement_etablie() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  sujet text;
BEGIN
  IF NEW.approbateur_id IS NULL THEN
    RAISE EXCEPTION 'EXP-06 : approbateur absent' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'approbations_changement_identifiee';
  END IF;
  SELECT u.sujet_oidc INTO sujet FROM utilisateurs u
   WHERE u.id = NEW.approbateur_id AND u.realm = 'plateforme' AND u.etat = 'ACTIF' AND u.supprime_le IS NULL;
  -- Le compte de secours (SEC-07, « secours:… ») n'est pas une session OIDC à second facteur : il n'approuve pas (ENG-10).
  IF NOT FOUND OR sujet LIKE 'secours:%' THEN
    RAISE EXCEPTION 'EXP-06 : l''approbateur n''est pas un compte humain actif de la plateforme'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'approbations_changement_compte';
  END IF;
  -- contracts/droits.yaml : changement.approuver n'est accordé qu'au rôle super_administrateur (rôle ACTUEL du compte).
  IF NOT EXISTS (SELECT 1 FROM appartenances a WHERE a.utilisateur_id = NEW.approbateur_id
                  AND a.organisation_id IS NULL AND a.role = 'super_administrateur' AND a.supprime_le IS NULL) THEN
    RAISE EXCEPTION 'EXP-06 : le droit changement.approuver (super_administrateur) manque à l''approbateur'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'approbations_changement_role';
  END IF;
  NEW.approuve_par := 'oidc:' || sujet;
  NEW.role_approbateur := 'super_administrateur';
  RETURN NEW;
END $$;
-- Nom antérieur à « approbations_changement_garde » : l'identité est posée avant le contrôle demandeur/approbateur.
CREATE TRIGGER approbations_changement_01_etablie BEFORE INSERT ON approbations_changement
  FOR EACH ROW EXECUTE FUNCTION approbations_changement_etablie();

-- L'appelant ne fournit plus que le compte : approuve_par et role_approbateur sont posés par la base.
REVOKE INSERT ON approbations_changement FROM souverain_app;
GRANT INSERT (changement_id, approbateur_id) ON approbations_changement TO souverain_app;
