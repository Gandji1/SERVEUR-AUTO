# ADR-34 — Antivirus des envois

Statut : BROUILLON — proposition de l'ingénieur, en attente de décision du MOA (ENG-01, ENG-11)
Date : 2026-12-07
Source : TDR ADR-34 (tableau §fonctions), SEC-13, DAT-11 ; ticket T2-08

## Contexte

DAT-11 et SEC-13 exigent l'analyse antivirus des fichiers reçus avant publication. Le TDR désigne ClamAV
(ADR-34) mais aucun fichier de décision n'existait, et aucune version n'est figée dans `versions.lock`.

## Proposition

ClamAV, démon `clamd` en service interne (jamais exposé hors du réseau de la plateforme), appelé par l'API par
le protocole INSTREAM (TCP). Le domaine ne dépend que du port `AnalyseurAntivirus`
(`apps/api/src/domaine/antivirus.ts`) ; l'adaptateur est `apps/api/src/infra/clamd.ts`.

- **Refus par défaut** : analyseur absent, injoignable, en délai, en erreur, ou fichier plus grand que
  `StreamMaxLength` : l'envoi est refusé (`ANALYSE_INDISPONIBLE`). Aucun fichier n'est jugé sain sans analyse.
- Image candidate, essayée le 2026-12-07 (EICAR détectée, fichier sain accepté, clamd injoignable → refus) :
  `mirror.gcr.io/clamav/clamav@sha256:918b668d446b43590ab99ed418b987b38dd8785a938a8d6e15f6836961458a83`
  (étiquette 1.4). Docker Hub étant saturé ici, le miroir est utilisé pour l'essai ; la référence canonique
  à figer est à choisir par le MOA (image officielle `docker.io/clamav/clamav`).
- Signatures : l'essai a utilisé la base livrée dans l'image. En exploitation, elles viennent du miroir
  interne (OBS-07, SEC-13) — ce miroir n'existe pas encore : à réaliser (lot concerné à confirmer).

## À décider par le MOA

1. Accepter ClamAV (déjà nommé par le TDR) et la version à figer dans `versions.lock` (via
   `infra/versions/relever.py`, non modifié ici).
2. Dimensionnement : clamd charge la base de signatures en mémoire (de l’ordre du Gio, à mesurer) ; placement (un clamd par région, INV-08).
3. Taille maximale analysable (`StreamMaxLength` de clamd, valeur par défaut à vérifier) face aux vidéos : analyse en flux ou par
   fichier de dépôt ? Au-delà, le fichier est refusé (choix prudent) tant que ce n'est pas tranché.
4. Licence : ClamAV est sous GPLv2 ; à inscrire dans `docs/juridique/licences.md` si accepté.

## Écarté

Service d'analyse en ligne (TDR ADR-34 : sort les fichiers des locataires de l'infrastructure, INV-01).
