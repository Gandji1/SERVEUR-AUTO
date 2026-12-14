-- 0039 — routes de passerelle posées par le moteur de déploiement (T2-11, APP-01). 0026 et 0027 restent intactes
-- (ENG-09) : une colonne est ajoutée, rien n'est modifié. Le moteur dérive routes_passerelle de routes_application
-- (nom → adresse du service de l'espace) ; `application_id` dit à qui est la route, pour qu'une reprise de la tâche
-- retrouve SA ligne et qu'une route posée à la main ou par une autre application ne soit jamais écrasée.
ALTER TABLE routes_passerelle ADD COLUMN application_id uuid REFERENCES applications (id);
CREATE INDEX routes_passerelle_application ON routes_passerelle (application_id) WHERE application_id IS NOT NULL;
