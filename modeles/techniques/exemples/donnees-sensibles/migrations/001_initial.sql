-- Dossiers chiffrés par l'application (AES-256-GCM) : la base ne voit que le chiffré ; l'identifiant et la date restent en clair.
CREATE TABLE dossiers (id bigserial PRIMARY KEY, nonce bytea NOT NULL, chiffre bytea NOT NULL, cree_le timestamptz NOT NULL DEFAULT now());
