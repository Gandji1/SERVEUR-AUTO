CREATE TABLE messages (id bigserial PRIMARY KEY, salon text NOT NULL, auteur text NOT NULL, texte text NOT NULL, cree_le timestamptz NOT NULL DEFAULT now());
CREATE INDEX messages_salon ON messages (salon, id);
