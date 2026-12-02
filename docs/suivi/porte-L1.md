# Porte du lot L1 — Socle

Exécutée le 2026-12-02 au commit `9071a22`, branche `ccr-5fc13b2f-msja0i`. Procédure : `.claude/skills/porte`.

**Verdict : NE PAS OUVRIR le lot L2.** La décision appartient au MOA. Aucun seuil, aucun essai et aucun
statut n'a été modifié pour faire passer la porte.

Motif en une phrase : 49 exigences exigées par la porte L1 ne sont pas prouvées — 29 du lot L1 et 20 des lots
antérieurs — et aucune dérogation signée ne les couvre.

## 1. Portes exécutées

| Porte | Résultat | Détail |
|---|---|---|
| `fmt`, `lint`, `typecheck` | **vert** | format, analyse statique et types stricts |
| `secrets` (gitleaks) | **vert** | aucun secret détecté dans le dépôt |
| `adr-versions` | **vert** | 43 composants, 53 ADR en vigueur, 0 anomalie |
| Dérogations (`infra/securite/controler_derogations.py`) | **vert** | 0 dérogation, 0 anomalie |
| `trace.py` (couverture) | **vert** | 287 exigences, 0 anomalie de traçabilité |
| `trace.py --porte L1` | **ÉCHEC** | 49 exigences non terminées (§2) |
| `test` (suites complètes) | **non exécutable ici** | le `globalSetup` Keycloak exige `quay.io`, refusé par la politique réseau : aucune exécution de vitest ne démarre avec la configuration du dépôt |
| `modeles` (TLC) | **non exécutable ici** | l'archive TLA+ vient de `nightly.tlapl.us`, refusé (403) |
| `vulnerabilites` | **non exécutable ici** | `osv-scanner` interroge `api.osv.dev`, refusé |
| `make verifier` (porte complète) | **non exécutable ici** | s'arrête sur `prerequis` : l'archive TLA+ manque |

Les suites qui ne dépendent pas de Keycloak ont été exécutées une à une avec une configuration temporaire
qui ne retire que ce `globalSetup` : `tests/grappe` (CLU-18, CLU-08), `tests/integration/noeuds`,
`tests/infra`. Elles sont vertes. **La porte qui fait foi reste `make verifier` sur une machine que l'agent
ne contrôle pas** (plan §4) : elle n'a pas été exécutée.

## 2. Traçabilité : 49 exigences non terminées

### 2.1 Lot L1 — 29 exigences, classées par ce qui les bloque

| Cause | Exigences | Ce qu'il faut |
|---|---|---|
| **Matériel et locaux du MOA** (18) | INF-01, INF-02, INF-03, INF-04 (T1-02) ; INF-07, INF-09, INF-13, INF-14, INF-15, INF-18 (T1-03) ; INF-05, INF-06, INF-11, INF-12, INF-17, SEC-01 (T1-01) ; INV-01, JUR-09 (T1-02) | machines, équipements de bordure, local technique. Configurations, inventaires, procédures et seuils sont prêts (`infra/reseau/`, `infra/materiel/`, `docs/exploitation/locaux-energie.md`) et marqués « non vérifié » ; les preuves sont des relevés signés et un balayage externe |
| **Banc de déverrouillage** (3) | AUT-01, AUT-03 (T1-04) ; SEC-03 (T1-05) | deux machines de socle sur alimentations distinctes, console hors bande, TPM et deux serveurs Tang. Non reproductible en simulation (ENG-07 interdit de simuler une preuve de résilience) |
| **Source de temps matérielle** (1) | INF-08 (T1-04) | récepteur GNSS ; la simulation prouve le service de temps, pas la justesse d'une source indépendante |
| **Hôte réseau refusé** (1) | OBS-07 (T1-04) | `codeberg.org` (image Forgejo) : les 7 essais d'exécution de `tests/socle` ne démarrent pas ici. Et, indépendamment du réseau, le miroir ne contient qu'un paquet, une image, un paquet npm et un module Go : la portée est insuffisante (rapport du 2026-12-02) |
| **Dépend d'un lot ultérieur** (4) | CLU-18 (T1-05, image de l'API publiée en T2-06) ; CLU-08 (T1-06, rotation des secrets d'applications en L2) ; ADM-05 (T1-09, portail locataire en L2, écart acté par D32) ; ADM-03 (T1-09, voir §2.3) | — |
| **En cours, sans obstacle externe** (2) | INV-05, INV-06 (T1-07) | criticité **haute** : à finir ici, ce sont les deux seules de ce tableau qui ne dépendent de personne |

### 2.2 Lots antérieurs — 20 exigences que la porte L1 exige aussi

| Ticket | Exigences | Nature |
|---|---|---|
| T0-01 | ENG-01, ENG-11 | inspection signée (preuves déposées, signature attendue) |
| T0-02 | ENG-03, ENG-04, ENG-05, ENG-06, ENG-10, ENG-12, **SEC-05** | garde-fous et intégration continue ; SEC-05 est de criticité haute |
| T0-03 | ENG-07, ENG-08 | banc P0 reproductible |
| T0-04 | API-01 | contrat d'API |
| T0-06 | DNS-02, DNS-17 | contrôle ICANN (preuve déposée, `preuves/DNS-02.md`) |
| T0-07 | ENG-15 | prototypes à risque |
| T0-08 | INF-16, JUR-03, JUR-06, JUR-08, JUR-11 | devis, nomenclature et avis juridiques : **réservés aux humains** (plan §9) |

Plusieurs de ces exigences ont leur preuve déposée dans `preuves/` et n'attendent qu'une signature du MOA.
Six (INF-16, JUR-03, JUR-06, JUR-08, JUR-11, et l'avis d'ENG-11) ne peuvent pas être produites par Claude
Code : devis, contrats et avis juridiques.

### 2.3 Finding : ADM-03 n'a pas à attendre le lot L5

Texte : « Récupération par lien à usage unique de 30 min, **ou** procédure hors ligne par codes de secours ;
aucune divulgation de l'existence d'un compte. » La passation renvoyait ADM-03 à SVC-10 (passerelle SMS,
lot L5) parce que D7 interdit le courriel externe, donc le lien n'a pas de canal de remise. Mais la seconde
branche du « ou » — codes de secours hors ligne — ne dépend d'aucun lot ultérieur, et la non-divulgation de
l'existence d'un compte est testable aujourd'hui. **ADM-03 peut être close dans L1 par la branche « codes de
secours », sans SVC-10.** À trancher par le MOA : fermer ADM-03 ainsi, ou la laisser ouverte jusqu'à L5.

## 3. Essais TST de la porte (plan §7.2)

| TST | Objet | État |
|---|---|---|
| TST-01 | créer, modifier, suspendre un client ; droits cloisonnés | **partiel** : ADM-01 prouvée ; ADM-08 (cycle de vie du locataire) est en L2 |
| TST-19 | authentification : 2FA, récupération, verrouillage, sessions, audit | **partiel** : ADM-02, ADM-04, ADM-06 prouvées ; ADM-03 et ADM-05 ouvertes (§2.1, §2.3) |
| TST-31 | graphe de démarrage sans cycle ; socle seul, grappe éteinte | **partiel** : AUT-02 prouvée (`tests/socle`) ; AUT-01 et AUT-03 demandent le banc |

Aucun des trois n'est complet, et aucun n'a été rejoué sur un banc : il n'y a pas de banc. Les sorties des
simulations ne sont pas déposées dans `preuves/`, qui est réservé aux preuves signées des méthodes I, D, A.

## 4. Défauts ouverts et dérogations

- **Défauts S1** (perte de données, faille, invariant violé) : **0 ouvert**.
- **Défauts S2** (exigence non satisfaite sans contournement) : les 49 exigences du §2 relèvent de cette
  gravité au sens du plan §1. Aucune n'est un défaut de code : ce sont des preuves non produites, faute de
  matériel, de banc, de signature ou d'un lot ultérieur.
- **Défauts S3** : la réplication synchrone du plan de contrôle est vérifiée comme politique appliquée, mais
  la preuve « privée de ses répliques, la grappe refuse de confirmer au lieu de perdre » reste non vérifiée
  (retirée parce qu'instable, renvoyée à T2-06).
- **Dérogations signées** : **0** (`infra/securite/controler_derogations.py`). Aucun invariant ne peut en
  recevoir (plan §1).
- **Tests ignorés ou instables** : 0. L'essai instable écrit pendant la correction de CLU-18 a été retiré, et
  son absence est écrite, plutôt que conservé sous une forme qui réussirait par chance.

## 5. Conclusion

**NE PAS OUVRIR le lot L2.** Deux lectures sont possibles, et le choix revient au MOA :

1. **Porte stricte** (plan §1 : 100 % des exigences du lot prouvées) : L1 reste ouverte jusqu'à la livraison
   du matériel et du local, puisque 22 de ses 29 exigences restantes sont des relevés physiques.
2. **Porte conditionnelle** : ouvrir L2 en acceptant par **dérogation écrite** les exigences qui dépendent du
   matériel, à condition qu'aucune ne touche un invariant — ce qui exclut INV-01 (propriété des machines) et
   INV-05, INV-06. Ces trois-là doivent donc être traitées d'abord, et INV-05 et INV-06 sont faisables ici.

Chemin le plus court vers une porte franchissable, dans l'ordre :

1. **Ici, sans personne d'autre** : INV-05 et INV-06 (criticité haute, T1-07), puis ADM-03 par la branche
   « codes de secours » si le MOA la retient.
2. **Quatre hôtes réseau à autoriser** pour que la porte soit rejouable dans cet environnement : `quay.io`
   (Keycloak, donc toute exécution de vitest), `codeberg.org` (Forgejo, donc OBS-07), `nightly.tlapl.us`
   (TLC, donc les modèles formels), `api.osv.dev` (analyse de vulnérabilités).
3. **Signatures du MOA** sur les preuves déjà déposées (`preuves/`) : ENG-01, ENG-11, DNS-02.
4. **Réservé aux humains** : devis et nomenclature (INF-16), avis juridiques (JUR-03, JUR-06, JUR-08,
   JUR-11), achats du matériel et du local.
5. **Banc** : T1-01 à T1-03, AUT-01, AUT-03, INF-08, SEC-03 — tout est écrit et prêt à être exécuté.

Rien dans ce document n'est une preuve : les preuves sont les essais exécutés et les relevés signés.
