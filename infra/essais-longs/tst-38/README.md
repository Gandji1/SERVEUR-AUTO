# TST-38 — 72 h sans intervention humaine, source de temps coupée (AUT-15, AUT-17, E-29 pt 5)

**Statut : NON VÉRIFIÉ.** Aucune de ces 72 h n'a été exécutée ni simulée (ENG-07). Ce dossier est la disposition prête à exécuter ;
elle exige le banc d'essais longs réservé (E-10), un récepteur GNSS coupable et la charge PRF-01 (matériel, non fourni ici).

## Disposition
| Étape | Qui | Outil |
|---|---|---|
| Préconditions, t0 figé (refus de toute reprise) | exploitant | `lancer.sh` |
| Coupure du GNSS et du temps de la grappe à t0 | exploitant (geste matériel) | — ; le plan de contrôle écrit `automatique.source_perdue` (apps/api/src/domaine/horloge-fond.ts, `tourHorloge`) |
| Charge PRF-01 ; une panne simple toutes les 24 h ; nombre noté dans `pannes.txt` | banc | — |
| Aucune intervention humaine (E-10 pt 4 : toute intervention invalide l'essai) | tous | journal d'audit |
| Relevé à t0 + 72 h : compte rendu d'autonomie | exploitant | `releve.sh` (`--en-cours` : point intermédiaire, jamais une preuve) |
| Signature du compte rendu et du relevé de dérive (E-29 « relevé signé ») | MOA / exploitant | méthode D |

Variables : `SOUVERAIN_JOURNAL_URL` (lecture du journal d'audit), `TST38_DONNEES` (défaut `./releves-tst-38`). Le plan de contrôle doit être compilé (`tsc -b`).

## Critères (compte rendu : `apps/api/src/outils/compte-rendu-autonomie.ts`)
Définitions reprises de T3-06, non redéfinies : seuil 72 h (§3.2, `infra/supervision/autonomie.py`) ; intervention humaine = auteur `oidc:…` (OBS-11).
`atteint` (code 0) : fenêtre ≥ 72 h, journal ordonné, `automatique.source_perdue` à t0, aucune intervention humaine, aucune alerte critique
d'horloge, source non rétablie, toutes les pannes injectées réparées ou escaladées. `non_atteint` (1) : un de ces points est violé.
`non_verifie` (3) : preuve insuffisante (fenêtre courte, source non coupée, pannes non déclarées, journal non ordonné).
Les tests (`tests/integration/autonomie-compte-rendu.test.ts`) vérifient le CALCUL sur des lignes fournies, pas la durée réelle.
