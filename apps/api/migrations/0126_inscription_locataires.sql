-- 0126 — D32 (portail des clients, inscription ouverte), ADM-06, ENG-09 : garde-fous d'abus de l'inscription.
-- Aucune table nouvelle, aucun changement de colonne ni de droit : les inscriptions sont des lignes du journal d'audit
-- (action `organisation.inscription`, adresse source et date) ; les quotas minimaux vivent dans `organisations.quotas`
-- (colonne existante) ; les valeurs par défaut sont des réglages de plateforme (migration 0125, liste fermée du code).
-- Seul ajout : un index PARTIEL qui rend bornés le décompte par adresse et par heure et le décompte par jour. Sans lui, chaque
-- inscription lirait tout le journal : une rafale d'inscriptions deviendrait elle-même une charge pour la base.
-- Index partiel, sans effet sur les lignes existantes ni sur le scellement de la chaîne (aucune colonne scellée touchée).
CREATE INDEX journal_audit_inscriptions ON journal_audit (adresse, date) WHERE action = 'organisation.inscription';
