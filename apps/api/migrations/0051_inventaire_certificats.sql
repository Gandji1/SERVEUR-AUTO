-- 0051 — PKI-05 : inventaire des certificats (racine, intermédiaires, sites) et registre des alertes d'échéance.
-- Ajout seul. Les certificats sont PUBLICS : jamais de clé privée dans cette table (ENG-10), garanti par contrainte.
-- Une alerte est unique par certificat, seuil et état (INV-07) : la tâche périodique peut être rejouée, relancée
-- ou exécutée par plusieurs instances sans jamais alerter deux fois pour le même certificat et le même seuil.
CREATE TABLE inventaire_certificats (
  empreinte text PRIMARY KEY,
  role text NOT NULL,
  sujet text NOT NULL,
  fin_validite timestamptz NOT NULL,
  pem text NOT NULL,
  inscrit_le timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE inventaire_certificats ADD CONSTRAINT inventaire_certificats_forme CHECK (
  empreinte ~ '^([0-9A-F]{2}:){31}[0-9A-F]{2}$'
  AND role IN ('racine', 'intermediaire', 'site')
  AND length(sujet) BETWEEN 1 AND 1024
  AND pem ~ '^[-]{5}BEGIN CERTIFICATE[-]{5}' AND pem !~ 'PRIVATE KEY' AND length(pem) <= 16384) NOT VALID;
ALTER TABLE inventaire_certificats VALIDATE CONSTRAINT inventaire_certificats_forme;

CREATE TABLE alertes_certificats (
  empreinte text NOT NULL REFERENCES inventaire_certificats (empreinte),
  seuil_jours integer NOT NULL,
  etat text NOT NULL,
  alerte_le timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (empreinte, seuil_jours, etat)
);
ALTER TABLE alertes_certificats ADD CONSTRAINT alertes_certificats_forme
  CHECK (seuil_jours BETWEEN 1 AND 3650 AND etat IN ('alerte', 'expire')
    AND empreinte ~ '^([0-9A-F]{2}:){31}[0-9A-F]{2}$' AND sans_secret(jsonb_build_array(empreinte))) NOT VALID;
ALTER TABLE alertes_certificats VALIDATE CONSTRAINT alertes_certificats_forme;

CREATE TRIGGER inventaire_certificats_logique BEFORE DELETE ON inventaire_certificats FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
CREATE TRIGGER alertes_certificats_logique BEFORE DELETE ON alertes_certificats FOR EACH STATEMENT EXECUTE FUNCTION interdire_suppression();
GRANT SELECT, INSERT (empreinte, role, sujet, fin_validite, pem) ON inventaire_certificats TO souverain_app;
GRANT SELECT, INSERT (empreinte, seuil_jours, etat) ON alertes_certificats TO souverain_app;
