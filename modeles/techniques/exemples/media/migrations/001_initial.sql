-- Métadonnées et octets des médias. En production les octets vivent dans le service « objets » (S3, compartiment
-- privé) ; cet exemple les range dans la base pour rester sans dépendance : voir docs/exploitation/sites-dynamiques.md.
CREATE TABLE medias (id bigserial PRIMARY KEY, titre text NOT NULL, type text NOT NULL, octets bigint NOT NULL, empreinte text NOT NULL, contenu bytea NOT NULL, transcodage text NOT NULL DEFAULT 'aucun', cree_le timestamptz NOT NULL DEFAULT now());
