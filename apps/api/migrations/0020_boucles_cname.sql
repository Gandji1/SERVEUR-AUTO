-- 0020 — DNS-09 : « aucune boucle » valait seulement pour un nom qui se désigne lui-même ou pour deux noms qui se
-- désignent mutuellement ; une chaîne a → b → c → a passait. La fonction de contrôle suit désormais la chaîne des
-- CNAME, quelle qu'en soit la longueur. La migration 0013 n'est pas modifiée (migration commitée).
CREATE OR REPLACE FUNCTION controler_enregistrement() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  autres integer;
  quota integer;
  fqdn text;
BEGIN
  -- Exclusivité du CNAME : seul sur son sous-domaine, dans les deux sens.
  IF NEW.type = 'CNAME' THEN
    SELECT count(*) INTO autres FROM enregistrements_dns e
      WHERE e.nom_id = NEW.nom_id AND e.sous_domaine = NEW.sous_domaine AND e.id <> NEW.id;
    IF autres > 0 THEN
      RAISE EXCEPTION 'CNAME exclusif : % porte déjà % enregistrement(s)', NEW.sous_domaine, autres
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSE
    SELECT count(*) INTO autres FROM enregistrements_dns e
      WHERE e.nom_id = NEW.nom_id AND e.sous_domaine = NEW.sous_domaine AND e.type = 'CNAME' AND e.id <> NEW.id;
    IF autres > 0 THEN
      RAISE EXCEPTION 'un CNAME existe déjà sur %, aucun autre enregistrement n''y est admis', NEW.sous_domaine
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  -- Aucune boucle : un CNAME ou un MX ne désigne ni son propre nom complet, ni un sous-domaine qui le
  -- désigne en retour (cycle à deux, le cas que produisent deux écritures concurrentes).
  IF NEW.type IN ('CNAME', 'MX') THEN
    SELECT CASE WHEN NEW.sous_domaine = '' THEN n.etiquette || '.' || x.nom
                ELSE NEW.sous_domaine || '.' || n.etiquette || '.' || x.nom END
      INTO fqdn
      FROM noms n JOIN extensions x ON x.id = n.extension_id WHERE n.id = NEW.nom_id;
    IF rtrim(NEW.valeur, '.') = fqdn THEN
      RAISE EXCEPTION 'boucle : % se désigne lui-même', fqdn USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- Toute longueur de cycle : la chaîne des CNAME est suivie depuis la cible ; si elle revient au nom écrit,
    -- c'est une boucle. La clause CYCLE arrête le parcours sur tout cycle rencontré : il se termine toujours,
    -- sans borne arbitraire de longueur.
    WITH RECURSIVE chaine(cible) AS (
      SELECT rtrim(NEW.valeur, '.')
      UNION ALL
      SELECT rtrim(e.valeur, '.')
        FROM chaine c
        JOIN enregistrements_dns e ON e.type = 'CNAME' AND e.id <> NEW.id
        JOIN noms n2 ON n2.id = e.nom_id JOIN extensions x2 ON x2.id = n2.extension_id
       WHERE c.cible = CASE WHEN e.sous_domaine = '' THEN n2.etiquette || '.' || x2.nom
                            ELSE e.sous_domaine || '.' || n2.etiquette || '.' || x2.nom END
    ) CYCLE cible SET en_cycle USING chemin
    SELECT count(*) INTO autres FROM chaine WHERE cible = fqdn;
    IF autres > 0 THEN
      RAISE EXCEPTION 'boucle : la chaîne issue de % revient à %', NEW.valeur, fqdn
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  -- DNS-08 : sous-domaines illimités DANS LA LIMITE d'un quota, paramétrable.
  SELECT valeur INTO quota FROM quotas_registre WHERE cle = 'sous_domaines';
  SELECT count(DISTINCT e.sous_domaine) INTO autres FROM enregistrements_dns e
    WHERE e.nom_id = NEW.nom_id AND e.sous_domaine <> NEW.sous_domaine;
  IF autres + 1 > quota THEN
    RAISE EXCEPTION 'quota de sous-domaines atteint (%)', quota USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
