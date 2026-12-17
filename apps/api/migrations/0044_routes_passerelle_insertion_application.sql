-- 0044 — correction de 0040 (T2-05, régression relevée à la troisième vérification). 0040 a retiré au rôle applicatif
-- l'INSERT table entière sur routes_passerelle (pour qu'il ne pose ni en_ligne_le ni niveau_crs) et ne l'a rendu que
-- pour les colonnes connues alors. Les colonnes ajoutées entre-temps par le moteur de déploiement et par le service
-- statique mutualisé — hote_amont et statique (0035, T2-13), application_id (0039, T2-11) — sont insérées par
-- l'application : sans ce droit, publier un site statique ou poser la route d'une application échouait
-- (« permission denied for table routes_passerelle »). 0040 reste intacte (ENG-09).
-- en_ligne_le, niveau_crs, id et cree_le restent hors du droit : la base les pose.
GRANT INSERT (hote_amont, statique, application_id) ON routes_passerelle TO souverain_app;
