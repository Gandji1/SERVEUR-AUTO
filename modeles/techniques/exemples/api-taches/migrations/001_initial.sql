-- File de tâches DURABLE dans la base (§10.4 : « tables de la base ») : rien n'est perdu si une instance s'arrête.
CREATE TABLE taches (id bigserial PRIMARY KEY, titre text NOT NULL, etat text NOT NULL DEFAULT 'attente' CHECK (etat IN ('attente', 'en_cours', 'terminee')), resultat text, cree_le timestamptz NOT NULL DEFAULT now(), termine_le timestamptz);
CREATE INDEX taches_attente ON taches (id) WHERE etat = 'attente';
