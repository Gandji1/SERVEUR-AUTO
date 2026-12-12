# Charte de nommage SouverainNet (JUR-01)

Projet de charte rédigé par l'agent (ticket T2-03). **Non validée** : à relire par le juriste et à valider par le MOA.
Sources : TDR JUR-01, DNS-03 à DNS-07, DNS-17 à DNS-19 ; errata E-03, E-07, E-12, E-15, E-21.

## 1. Objet et indicateur fiable

La charte régit l'attribution des noms des extensions du réseau souverain (`.bni`, `.afriq`, `.zeta`, `.souverain`
et les extensions alignées `.nete`, `.orga`). Ces extensions sont des zones privées : un visiteur qui tape `.net`
ou `.org` n'arrive jamais chez SouverainNet.

**Comment reconnaître un site SouverainNet.** L'indicateur fiable est le **nom affiché par le navigateur** (barre
d'adresse) ou par l'application intégrée. Les sites des extensions alignées portent en plus un bandeau « Site
SouverainNet » (informatif : il peut manquer sur une réponse qui n'est pas une page HTML) ; leur icône d'onglet est
celle de l'écosystème tant que l'organisation n'a pas été vérifiée par le support.

## 2. Attribution

1. Un nom (étiquette + extension) est unique dans l'écosystème (DNS-03). Premier demandeur servi : la réservation
   est atomique (DNS-06) ; elle dure 3 jours, le temps de finir la demande.
2. Format : 2 à 63 caractères ASCII (a-z, 0-9, tiret), ni tiret en bord, ni deux tirets consécutifs, au moins
   une lettre. Aucune conversion de casse ou d'Unicode n'est faite : une entrée hors de ces caractères est refusée.
3. Le nom est attribué à une organisation, jamais à une personne sans organisation. Un transfert exige l'accord des
   deux parties ou une décision motivée du super-administrateur (DNS-07).

## 3. Durées (valeurs par défaut, paramétrables par le MOA, DNS-05)

| Phase | Durée | Effet |
|---|---|---|
| Réservation | 3 jours | nom non résolu, repris si non finalisé |
| Période active | 1 an | renouvelable |
| Expiration proche | 30 jours avant l'échéance | avertissement du titulaire |
| Grâce | 30 jours après l'échéance | le nom résout encore ; renouvellement possible |
| Rétention | 30 jours | nom non résolu, restaurable par son titulaire |
| Quarantaine | 30 jours | nom non résolu, non attribuable |
| Blocage pour abus | 12 mois | nom supprimé pour abus ; puis revue motivée avant toute remise en vente |
| Transfert en attente | 7 jours | sans réponse, le transfert est annulé |

À chaque changement de titulaire, la génération du nom change : nouvelle origine, état purgé, courriel interne et
client d'identité de l'ancien titulaire jamais transmis, alias (CNAME) qui visent le nom désactivés (E-15).

## 4. Noms réservés

Sont réservés à la plateforme, par extension : `www`, `acces`, `id`, `compte`, `annuaire`, `portail`, `registre`,
`s3`, `ntfy`, `turn`, `wpad`, `autoconfig`, `_acme-challenge`, ainsi que les noms à usage spécial (`test`,
`example`, `invalid`, `localhost`, `local`, `onion`, `internal`, `home`, `mail`, `lan`…). La liste, administrable,
est tenue par le MOA ; elle n'est pas close.

## 5. Extensions alignées : marques et imitation (DNS-17, DNS-18)

Dans une extension alignée, sont **refusées** à l'enregistrement :
1. une étiquette identique à une marque ou à un domaine mondial notoire, tirets ignorés (`pay-pal` = `paypal`) ;
2. une étiquette distante d'une lettre d'un nom notoire (ajout, retrait, remplacement, échange de deux lettres) ;
3. une étiquette qui ne diffère que par des caractères confondables (`0`/`o`, `1`/`l`/`i`, `rn`/`m`, `vv`/`w`).

La liste des noms notoires est **datée** et administrée par le MOA ; la liste initiale est un amorçage non exhaustif.
Il est **interdit**, dans toute extension alignée, d'imiter un service tiers, une banque ou une administration, et
aucun certificat de l'autorité publique n'est demandé pour un nom de ces extensions. Sanction : suspension
immédiate du nom (§7). Les noms proches d'un nom déjà enregistré sont admis mais signalés au support.

## 6. Litiges de marques et voies de recours

1. **Refus à l'enregistrement.** Le demandeur reçoit le motif et le nom notoire en cause. Il peut contester par écrit
   en joignant la preuve de son droit (marque déposée, homonymie légitime). Le support répond sous 5 jours ouvrés ;
   le MOA tranche en dernier ressort ; un nom retiré de la liste notoire l'est avec un motif écrit.
2. **Plainte d'un tiers contre un nom enregistré.** Le titulaire est averti et dispose de 7 jours pour répondre,
   sauf imitation manifeste (§7). Décision motivée du MOA ; recours devant la juridiction compétente restant ouvert.
3. Le titulaire dont le nom est suspendu ou supprimé pour abus peut demander un réexamen motivé sous 30 jours ; le
   nom reste suspendu pendant l'examen.

## 7. Signalement d'imitation et suspension

Toute personne peut signaler un nom qui en imite un autre. Le signalement est **examiné par le support** ; seul un
signalement **qualifié** suspend le nom, par décision motivée et journalisée, **sous 24 heures** après réception
du signalement. Un signalement non qualifié n'a aucun effet sur le nom. Le titulaire est averti et dispose du
recours du §6.

## 8. Risques résiduels (E-15 §5)

La charte ne peut pas supprimer tous les effets d'une reprise de nom. Restent possibles, hors du contrôle de
SouverainNet :
- des **copies de pages** conservées par des tiers (archives, moteurs de recherche, captures) qui continuent de
  présenter l'ancien contenu d'un nom expiré, transféré ou supprimé ;
- des **signets**, liens et favoris d'usagers qui mènent à un nom repris par un nouveau titulaire : le visiteur peut
  y retrouver un site différent de celui qu'il attendait.

Mesures : nouvelle origine et état purgé à chaque changement de titulaire, quarantaine de 30 jours, blocage de
12 mois après abus, et vérification du **nom affiché par le navigateur** (§1) avant toute saisie de données
sensibles. Le titulaire d'un nom en fin de vie doit prévenir ses visiteurs et retirer ses liens.
L'hameçonnage par confusion avec `.com`, `.net`, `.org` (RSK-16) est un risque élevé, traité par §5 et §7 mais non
éliminé.

## 9. Points soumis à la validation du MOA et du juriste

- Délais de réponse (5 jours ouvrés, 7 jours, 30 jours) : valeurs proposées par l'agent, non issues du TDR.
- Liste initiale des noms notoires et des noms réservés, à compléter.
- Lecture de « identique » avec tirets ignorés.
- Droit applicable, juridiction compétente et conditions générales : à fixer par le juriste (non traités ici).
