-- 0074 — T3-12 : le nom de nœud des repères d'horloge est couvert par le contrôle de secret (ADM-12).
-- Contrainte NOT VALID puis VALIDATE (ENG-09) ; 0073 n'est pas modifiée.
ALTER TABLE horloge_reperes ADD CONSTRAINT horloge_reperes_sans_secret
  CHECK (sans_secret(jsonb_build_array(noeud))) NOT VALID;
ALTER TABLE horloge_reperes VALIDATE CONSTRAINT horloge_reperes_sans_secret;
