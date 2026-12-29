# Gabarit — contrat d'hébergement SouverainNet (JUR-07)

**Gabarit non validé.** Rédigé par l'agent (ticket T5-07) à partir du TDR (§8.5, §20.3, APP-02, ADM-08, ADM-09) ; il n'est
pas un avis juridique (TDR §21). Chaque champ écrit entre doubles accolades majuscules est une **décision du MOA ou du juriste** : le code refuse de
produire un contrat tant qu'un champ reste vide (`apps/api/src/domaine/contrat.ts`, échec fermé). Les engagements de
service (annexe A) sont **générés** depuis le tableau §8.5 du TDR : ne jamais les saisir à la main.

---

## Contrat d'hébergement n° {{NUMERO_CONTRAT}}

**Entre** {{PRESTATAIRE}} (« le Prestataire ») **et** {{CLIENT}} (« le Client »), identifié dans la plateforme par
l'organisation {{IDENTIFIANT_ORGANISATION}}.

### 1. Objet
Le Prestataire héberge les sites et applications du Client sur des machines qu'il possède et exploite, dans la région
{{REGION}} ({{PAYS_REGION}}). Le Client choisit pour chaque application une classe de service (annexe A).

### 2. Durée et résiliation
Durée : {{DUREE_CONTRAT}}. Chaque partie peut résilier avec un préavis de {{PREAVIS_RESILIATION_JOURS}} jours.
La procédure de fin de contrat est décrite à l'annexe C.

### 3. Prix, facturation et paiement
Les prix sont ceux des plans tarifaires publiés pour chaque classe de service (ressources : processeur, mémoire,
stockage, trafic, sauvegardes), consultables dans l'espace du Client. Une facture numérotée est émise chaque mois à
partir de la consommation mesurée. Devise : {{DEVISE_FACTURATION}}. Taxes et mentions légales : {{TAXES_ET_MENTIONS}}.
Délai de paiement : {{DELAI_PAIEMENT_JOURS}} jours. Moyens de paiement acceptés : {{MOYENS_DE_PAIEMENT}}.
Les factures sont conservées {{CONSERVATION_FACTURES_ANNEES}} ans. Une erreur de facturation se corrige par un avoir ;
une facture émise n'est jamais modifiée.

### 4. Impayés
En cas de facture impayée après l'échéance, le Prestataire procède par étapes : rappel, préavis, limitation, puis
suspension, aux délais suivants : {{CALENDRIER_RELANCES}}. La suspension coupe l'accès aux sites du Client **sans
détruire ses données**. Aucune donnée n'est supprimée avant un délai de {{DELAI_SUPPRESSION_IMPAYE_JOURS}} jours après le
début de la suspension et, en tout état de cause, avant l'expiration de la rétention de l'annexe C.

### 5. Engagement de service
Voir l'annexe A. Ce sont des **objectifs** mesurés (OBS-05), recalculés avec les mesures réelles du site ; les crédits
ou pénalités éventuels en cas de non-respect sont : {{CREDITS_DE_SERVICE}}.

### 6. Responsabilités et contenus
Le Client respecte les conditions d'usage ({{REFERENCE_CONDITIONS_USAGE}}). Limite de responsabilité du Prestataire :
{{LIMITE_RESPONSABILITE}}.

### 7. Droit applicable et juridiction
Droit applicable : {{DROIT_APPLICABLE}}. Juridiction compétente : {{JURIDICTION}}.

---

## Annexe A — Engagement de service (généré depuis le §8.5 du TDR)

{{ENGAGEMENTS_DE_SERVICE}}

Ces valeurs supposent un site disponible au moins à 99,7 % et doivent être recalculées avec les mesures réelles ; un
engagement à 99,9 % exige le multi-régions et une bascule éprouvée (TDR §8.5).

## Annexe B — Politique de confidentialité

Responsable du traitement : {{RESPONSABLE_TRAITEMENT}}. Contact : {{CONTACT_CONFIDENTIALITE}}.
Données traitées par la plateforme : comptes et rôles, journaux d'audit (sans secret), consommation mesurée,
factures. Les données hébergées appartiennent au Client ; le Prestataire n'y accède pas hors intervention demandée.
Formalités et obligations légales applicables aux données personnelles (JUR-03) : {{FORMALITES_DONNEES_PERSONNELLES}}.
Durées de conservation : factures {{CONSERVATION_FACTURES_ANNEES}} ans ; journaux : {{CONSERVATION_JOURNAUX}}.
Les données de santé et autres données sensibles sont exclues tant que les formalités de JUR-04 ne sont pas remplies.

## Annexe C — Export des données et fin de contrat

1. **Export à tout moment** : le Client exporte sa consommation mesurée et ses factures (formats CSV ou JSON) depuis
   l'API (portée `consommation:lire`) et télécharge ses sauvegardes (portée `sauvegardes:telecharger`).
2. **Fin de contrat** : à la date de fin, les applications sont supprimées selon l'action « supprimer » (saisie du nom,
   sauvegarde finale), qui **conserve les données {{RETENTION_JOURS}} jours** (APP-02, restaurables par le Client).
3. **Restitution** : le Prestataire remet au Client une archive de ses données dans un délai de
   {{DELAI_RESTITUTION_JOURS}} jours à compter de sa demande, aux frais de {{FRAIS_RESTITUTION}}.
4. **Effacement** : après la rétention, les données sont effacées de manière irréversible ; un certificat
   d'effacement est remis sur demande.
5. Les factures et pièces comptables sont conservées par le Prestataire pour la durée légale ({{CONSERVATION_FACTURES_ANNEES}} ans).
