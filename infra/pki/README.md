# infra/pki

`ceremonie.sh` : cérémonie d'autorités (racine, intermédiaire, feuille d'essai). Les clés d'essai sont éphémères.

## Alertes d'expiration (PKI-05)

- Branché : la chaîne publiée (`SOUVERAIN_CHAINE_PUBLIEE`) alimente l'inventaire (`inventaire_certificats`) à chaque
  tour périodique de `demarrer` ; alerte unique par certificat et par seuil (180 j autorité).
- Alerte de site non branchée : source des certificats de site à désigner (ENG-11). Les certificats de site (30 jours,
  seuil 10 jours, TDR l.1141) sont obtenus par la passerelle (Caddy, ACME auprès de step-ca) et restent dans son
  stockage local ; aucun inventaire, API ni dossier lisible par le plan de contrôle ne les expose aujourd'hui.
