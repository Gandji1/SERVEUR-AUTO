-- 0073 — AUT-15 (T3-12) : repère d'horloge de chaque nœud (plancher). Table nouvelle seulement (ENG-09) ; rien n'est supprimé.
-- Le plancher est le plus petit instant que l'horloge du nœud ne doit JAMAIS redescendre en dessous : il survit au redémarrage,
-- de sorte qu'une horloge matérielle remise à zéro par une coupure (source de temps perdue) soit détectée comme un saut arrière
-- et non crue. Il ne fait que croître (GREATEST à l'écriture, trigger de garde contre toute baisse).
CREATE TABLE horloge_reperes (
  noeud text PRIMARY KEY CHECK (noeud ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  plancher timestamptz NOT NULL,
  maj_le timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE horloge_reperes IS 'AUT-15 : plancher d''horloge par nœud (croissant seulement), relu au démarrage';

CREATE FUNCTION horloge_reperes_croissant() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.plancher < OLD.plancher THEN
    RAISE EXCEPTION 'le plancher d''horloge ne peut pas baisser (AUT-15)' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER horloge_reperes_croissant BEFORE UPDATE ON horloge_reperes
  FOR EACH ROW EXECUTE FUNCTION horloge_reperes_croissant();

GRANT SELECT, INSERT, UPDATE (plancher, maj_le) ON horloge_reperes TO souverain_app;
