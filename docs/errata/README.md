# Errata du TDR V2.1

Un fichier par erratum (`E-xx.md`). Chacun cite le texte fautif (numéros de ligne du TDR V2.1,
empreinte `610d8eef…`), décrit le défaut, la correction retenue, la preuve exigée et les tickets touchés.

## Statut

Le 28 novembre 2026, le MOA a délégué à Claude Code la conduite du projet sans interruption
(« tu n'as pas besoin de dépendre de quelqu'un »). En conséquence :

- chaque erratum porte « Statut : appliqué par délégation » et fait foi pour la réalisation, au rang des
  errata approuvés (CLAUDE.md, priorité 1), tant que le MOA ne l'a pas renversé ;
- la ligne « Approuvé par : » reste **vide** : seule la signature du MOA la remplit. Aucune ligne ne doit
  être signée à sa place ;
- **exception** : un point qui toucherait un invariant, assouplirait un seuil ou une cible chiffrée, ou
  ajouterait une dépendance externe n'est **pas** appliqué par délégation ; il est marqué « en attente du
  MOA » et la lecture la plus protectrice s'applique (ENG-11) ;
- un erratum renversé par le MOA est marqué « Renversé le … » et ses effets sont repris par un nouvel
  erratum ; il n'est jamais effacé.

## Index (trié par gravité)

| N° | Gravité | Objet |
|---|---|---|
| E-01 | S1 | Une origine web par site au niveau N0, domaines séparés |
| E-12 | S1 | `.come` en collision avec une candidature ICANN 2026 |
| E-14 | S1 | Requêtes et relais vers des adresses internes (SSRF) |
| E-15 | S1 | Reprise d'un nom expiré ou transféré |
| E-16 | S1 | Écritures hors ligne : changement d'origine et îlot |
| E-17 | S1 | Garage : synchronisation disque et exposition des ports |
| E-18 | S1 | PKI : contraintes de noms, révocation, validation ACME |
| E-19 | S1 | INV-01 et INV-06 contredits par Web Push et les défauts sortants |
| E-36 | S1 | Interopérabilité externe : pont courriel, chat invité, relais média (L5) |
| E-02 | S2 | Message d'activation contre ouverture immédiate |
| E-03 | S2 | Double origine, identité, liens entre sites |
| E-04 | S2 | Déverrouillage TPM + Tang, socle |
| E-05 | S2 | Disjoncteur de remédiation (reclassé de S1) |
| E-06 | S2 | Démarrage à froid : cible, ordre, cycle d'amorçage |
| E-07 | S2 | Bandeau des extensions alignées |
| E-08 | S2 | Bilan d'énergie |
| E-09 | S2 | Couverture des exigences et conditions de réception |
| E-13 | S2 | Contrôle ICANN permanent |
| E-20 | S2 | Inscription des nœuds : jeton, quarantaine, TPM |
| E-21 | S2 | Noms : grammaire et machine à états |
| E-22 | S2 | API : idempotence, pagination, contrat |
| E-23 | S2 | Hors connexion : cache, synchronisation, durées |
| E-24 | S2 | Comptes sans courriel externe |
| E-25 | S2 | Sauvegardes : chiffrement, immuabilité, RPO, capacité |
| E-26 | S2 | Chiffrement entre nœuds, flux par flux |
| E-27 | S2 | Capacité et maintenance en P1 |
| E-28 | S2 | Admission : la plateforme bloquée par SEC-11 |
| E-29 | S2 | Horloge : bornes chiffrées |
| E-30 | S2 | Cloisonnement des bases et du cache mutualisés |
| E-31 | S2 | Un fournisseur d'identité unique |
| E-10 | S3 | Essais longs et calendrier |
| E-11 | S3 | Chiffrement de bout en bout et modération |
| E-32 | S3 | Table des droits et verrouillage des comptes |
| E-33 | S3 | Composants sans ADR |
| E-34 | S3 | Annexes B et H |
| E-35 | S3 | Cohérence rédactionnelle |

Les décisions D1 à D14, et les décisions nouvelles qu'imposent ces errata, sont dans
`docs/decisions/registre.md`.
