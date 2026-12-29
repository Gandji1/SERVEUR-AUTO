-- Étape 1 : publications et commentaires.
CREATE TABLE publications (id bigserial PRIMARY KEY, texte text NOT NULL, cree_le timestamptz NOT NULL DEFAULT now());
CREATE TABLE commentaires (id bigserial PRIMARY KEY, publication_id bigint NOT NULL REFERENCES publications (id) ON DELETE CASCADE, texte text NOT NULL, cree_le timestamptz NOT NULL DEFAULT now());
