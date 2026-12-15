-- 0042 — droits d'insertion des routes de sites statiques (T2-13 : ADR-20). 0040 a restreint l'INSERT de
-- routes_passerelle à une liste de colonnes (SEC-10) ; les colonnes ajoutées ensuite par 0035 (hote_amont, statique)
-- et 0039 (application_id : à qui est la route) n'y figuraient pas, et le moteur ne pouvait plus poser la route d'un
-- site. Droits d'INSERT seulement sur ces trois colonnes : niveau, en_ligne_le, id et cree_le restent à la base.
GRANT INSERT (hote_amont, statique, application_id) ON routes_passerelle TO souverain_app;
