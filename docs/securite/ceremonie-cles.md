# Cérémonie des clés de certification — procédure (PKI-04, E-18)

Statut : **procédure écrite, répétée sur clés éphémères** (`infra/pki/ceremonie.sh`, preuves
`tests/securite/pki-ceremonie.test.ts`). Ni signée ni validée : « Validé par » et « Approuvé par » restent
au MOA. Aucune clé réelle n'est produite par la répétition (ENG-10).

## Principes (TDR §15.1, E-18)

- Racine : hors ligne, 10 ans, **deux copies scellées en deux lieux**, clé chiffrée par une phrase de passe
  partagée entre détenteurs ; contrainte de noms **critique** (`apps/api/src/domaine/pki.ts`, `construireContrainte`).
- Intermédiaire par région : 2 ans au plus, step-ca (ADR-11), même contrainte ou plus étroite. Clé sur module
  matériel si disponible, sinon chiffrée et déverrouillée par Tang (E-18 §2).
- La liste des extensions est figée **avant** la cérémonie de la racine ; ajouter une extension crée un nouvel
  intermédiaire, jamais une racine (PKI-06). Une extension absente de la racine exige une décision du MOA.
- Toute cérémonie a un **témoin** qui consigne le déroulé et ne détient aucune clé ; le script refuse de
  s'exécuter sans libellé de témoin et journalise chaque étape (`journal-ceremonie.txt`).

## 1. Création de la racine

1. Poste hors ligne ; témoin présent ; contrainte produite par `versOpenssl(construireContrainte({extensions}))`
   à partir de la liste signée, relue à voix haute par le témoin.
2. `ceremonie.sh racine <dossier> racine` (clé chiffrée, certificat contraint critique).
3. Vérifier : `openssl x509 -noout -ext nameConstraints` montre extensions permises, `0.0.0.0/0` et `::/0`
   exclues, sous-arbres courriel et URI fermés (`invalid`).
4. `ceremonie.sh sceller_racine <dossier> racine` : deux copies, empreintes comparées, clé retirée du poste.
5. Le témoin consigne les empreintes du certificat et des deux copies.

## 2. Émission ou renouvellement d'un intermédiaire (au plus tous les 2 ans ; alerte à 180 jours, PKI-05)

1. Sortir la clé de racine d'un lieu (`sortir_racine`), saisir la phrase de passe.
2. `ceremonie.sh intermediaire <dossier> racine <nom>` : **nouvelle clé**, même contrainte (contrôle :
   `controlerChaine` ne renvoie aucun manquement).
3. Publier la nouvelle chaîne ; l'ancienne reste valable jusqu'à son terme (recouvrement).
4. Re-sceller la racine (`sceller_racine`) ; le témoin vérifie que la clé a quitté le poste.

## 3. Remplacement de la racine

1. Créer une nouvelle racine (§1) et un nouvel intermédiaire dessous (§2).
2. Diffuser **les deux racines** dans la configuration signée du client pendant la transition : un client qui
   n'a que l'une refuse la chaîne de l'autre (essai).
3. Après recouvrement complet, retirer l'ancienne racine de la confiance.

## 4. Compromission d'un intermédiaire

1. Sortir la racine, `ceremonie.sh revoquer <dossier> racine <intermédiaire>` (liste signée par la racine,
   motif keyCompromise), émettre un nouvel intermédiaire (§2), re-sceller.
2. Diffuser la liste dans la configuration signée du client (E-18 §2 ; tickets T4-04).
3. Compromission de la racine : procédure §3 immédiate ; incident déclaré au MOA.

## Points à trancher par le MOA (non inventés ici)

Algorithme et taille des clés réelles (P-256 pris pour l'essai) ; détenteurs, lieux et mode de partage de la
phrase de passe ; forme du support scellé ; format de diffusion de la liste de révocation ; durée de recouvrement
d'un remplacement de racine ; nom de service de l'autorité (son certificat TLS doit entrer dans la contrainte).
