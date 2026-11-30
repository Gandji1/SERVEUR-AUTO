-- 0006 — SEC-07, moindre privilège : le rôle applicatif ne peut plus ouvrir seul une session de secours.
-- Vérification indépendante : avec INSERT sur sessions_secours, souverain_app créait une session sans aucune
-- part, sans audit d'activation ni alerte. Désormais, seule la fonction activer_secours (droits du propriétaire)
-- l'ouvre, et seulement sur présentation d'une preuve qui n'existe que si le secret a été reconstitué (3 parts) :
-- preuve = HMAC-SHA256(secret, « souverainnet/secours/activation ») ; la base n'en garde que le SHA-256.
-- Session, événement et audit sont écrits dans la même transaction. Ajout seulement (ENG-09).

ALTER TABLE compte_secours ADD COLUMN preuve_empreinte bytea CHECK (octet_length(preuve_empreinte) = 32);

REVOKE INSERT ON sessions_secours FROM souverain_app;

CREATE FUNCTION activer_secours(p_preuve bytea, p_empreinte_jeton bytea, p_duree_s integer, p_adresse inet, p_abscisses smallint[])
RETURNS TABLE (session_id uuid, expire_le timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  attendue bytea;
  s sessions_secours%ROWTYPE;
BEGIN
  SELECT c.preuve_empreinte INTO attendue FROM compte_secours c WHERE c.id = 1;
  IF attendue IS NULL OR p_preuve IS NULL OR octet_length(p_preuve) <> 32 OR sha256(p_preuve) <> attendue THEN
    RAISE EXCEPTION 'activation de secours refusée' USING ERRCODE = '28000';
  END IF;
  IF p_duree_s IS NULL OR p_duree_s < 1 OR p_duree_s > 3600 THEN
    RAISE EXCEPTION 'durée de session de secours invalide' USING ERRCODE = '22023';
  END IF;
  IF p_abscisses IS NULL OR cardinality(p_abscisses) < 3 OR cardinality(p_abscisses) > 5 THEN
    RAISE EXCEPTION 'parts présentées invalides' USING ERRCODE = '22023';
  END IF;
  INSERT INTO sessions_secours (empreinte, expire_le)
    VALUES (p_empreinte_jeton, now() + make_interval(secs => p_duree_s)) RETURNING * INTO s;
  INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation)
    VALUES ('secours', s.id, 1, 'secours.active', jsonb_build_object('expireLe', s.expire_le),
            replace(s.id::text, '-', ''));
  INSERT INTO journal_audit (auteur, action, ressource, apres, adresse)
    VALUES ('secours', 'secours.active', 'secours/' || s.id,
            jsonb_build_object('expireLe', s.expire_le, 'parts', to_jsonb(p_abscisses)), p_adresse);
  RETURN QUERY SELECT s.id, s.expire_le;
END $$;

REVOKE ALL ON FUNCTION activer_secours(bytea, bytea, integer, inet, smallint[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION activer_secours(bytea, bytea, integer, inet, smallint[]) TO souverain_app;
