-- 0056 — OBS-12 (T3-06) : vue de lecture « actions automatiques et changements » du journal d'audit, pour le tableau de bord.
-- Vue seulement (ENG-09 : aucune table modifiée, aucun DROP) : elle ne copie rien, le journal d'audit reste l'unique source (INV-05).
-- Catégories : « changement » (action changement.*, EXP-06) ; « automatique » (auteur systeme:* ou action automatique.*, AUT-12).
-- Les colonnes avant/après et l'adresse ne sont PAS exposées : le tableau lit la nature de l'action, pas son contenu.
-- Droit de lecture : accordé par l'exploitation au rôle de lecture du tableau de bord (infra/supervision/journal-audit-lecteur.sql),
-- jamais à souverain_app ni ici (le rôle est propre à chaque déploiement).
CREATE VIEW supervision_actions WITH (security_barrier = true) AS
  SELECT numero,
         date,
         auteur,
         action,
         ressource,
         CASE WHEN action LIKE 'changement.%' THEN 'changement' ELSE 'automatique' END AS categorie,
         apres ->> 'motif' AS motif,
         apres ->> 'resultat' AS resultat,
         rang
    FROM journal_audit
   WHERE action LIKE 'changement.%' OR action LIKE 'automatique.%' OR auteur LIKE 'systeme:%';
COMMENT ON VIEW supervision_actions IS 'OBS-12 : actions automatiques (AUT-12) et changements (EXP-06) du journal d''audit, en lecture seule';
