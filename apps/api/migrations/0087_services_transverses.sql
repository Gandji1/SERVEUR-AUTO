-- 0087 — T5-01 (SVC-12, SVC-13, E-36 §7, D33) : socle des services transverses. Table nouvelle seulement (ENG-09).
-- Un service transverse est une APPLICATION de l'écosystème (SVC-12) ; cette table ne porte que son rôle et son état
-- par région : inactif jusqu'à ce que ses tests aient réussi dans la région (SVC-13). La base le refuse même en SQL
-- direct (services_actif_apres_tests).
-- « bridge » (D33) : refusé tant que les modalités du MOA ne sont pas fournies (domaine réel du relais, machine, ADR
-- des trois composants). La base refuse l'état ACTIF pour ce code ; lever cette contrainte est l'objet d'une
-- migration ultérieure, après la réponse écrite du MOA — jamais d'une délégation (E-36, « Questions ouvertes »).
CREATE TABLE services_transverses (
  code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9-]{1,39}$'),
  region text NOT NULL CHECK (length(region) BETWEEN 1 AND 63),
  application_id uuid NOT NULL REFERENCES applications (id),
  etat text NOT NULL DEFAULT 'INACTIF' CHECK (etat IN ('INACTIF', 'ACTIF')),
  resultat_tests text CHECK (resultat_tests IS NULL OR resultat_tests IN ('REUSSI', 'ECHEC')),
  tests_le timestamptz,
  tests_reference text CHECK (tests_reference IS NULL OR length(tests_reference) BETWEEN 3 AND 200),
  tests_empreinte text CHECK (tests_empreinte IS NULL OR tests_empreinte ~ '^[0-9a-f]{64}$'),
  tests_couverts jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(tests_couverts) = 'array'),
  cree_par text NOT NULL CHECK (length(cree_par) BETWEEN 1 AND 200),
  cree_le timestamptz NOT NULL DEFAULT now(),
  active_par text CHECK (active_par IS NULL OR length(active_par) BETWEEN 1 AND 200),
  active_le timestamptz,
  desactive_par text CHECK (desactive_par IS NULL OR length(desactive_par) BETWEEN 1 AND 200),
  desactive_le timestamptz,
  motif_desactivation text CHECK (motif_desactivation IS NULL OR length(motif_desactivation) BETWEEN 1 AND 500),
  maj_le timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (code, region),
  CONSTRAINT services_actif_apres_tests CHECK (etat <> 'ACTIF'
    OR (resultat_tests = 'REUSSI' AND tests_le IS NOT NULL AND tests_empreinte IS NOT NULL
        AND active_par IS NOT NULL AND active_le IS NOT NULL)),
  CONSTRAINT services_bridge_ferme CHECK (code <> 'bridge' OR etat = 'INACTIF')
);
-- Une application sert un seul service : une panne ou une désactivation ne peut viser qu'un service (SVC-12).
CREATE UNIQUE INDEX services_transverses_application ON services_transverses (application_id);

GRANT SELECT, INSERT, UPDATE ON services_transverses TO souverain_app;
