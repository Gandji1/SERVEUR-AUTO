# Guide du dépôt SouverainNet

Destinataires : l'équipe technique et Claude Code. Référence : TDR V2.1 §23, plan d'exécution §4 à §6.

## Arborescence (TDR §23.1)

| Dossier | Contenu | Lot |
|---|---|---|
| `contracts/` | `openapi.yaml` (API-01), `souverain.schema.json` (APP-04), `machines/*.json` (machines à états), `src/` (moteur et validation, paquet `@souverainnet/contracts`) | L0 |
| `apps/api`, `apps/web`, `apps/activation` | Plan de contrôle (NestJS), panneau (React), page d'activation | L1, L4 |
| `workers/` | Réconciliateurs et tâches (pg-boss) | L1 |
| `agent-node/`, `client-desktop/`, `client-android/` | Agent de nœud et client de bureau (Go), application Android (Kotlin) | L1, L4 |
| `infra/` | Infrastructure en code ; outils de relevé (`versions/`, `dns/verif-icann/`, `trace/`) | L0 → L7 |
| `templates/` | Modèles et applications d'exemple (APP-08 à APP-10) | L2 |
| `lab/` | Banc P0 et injection de pannes | L0 |
| `tests/` | Tous les tests ; seuls ceux-ci sont vus par `tools/trace.py` | — |
| `docs/` | TDR, errata, décisions, ADR, guides, guides d'intervention, sécurité, vérifications datées | — |
| `plan/`, `preuves/` | Matrice et avancement ; preuves signées des méthodes I, D, A | — |

## Installer et vérifier

```bash
make -f Makefile.projet setup
```

```bash
make verifier
```

`make verifier` enchaîne, en échouant fermé : tests des garde-fous du kit, traçabilité (`tools/trace.py`),
prérequis (Node 26, outils figés), formatage, analyse statique, types stricts, tests unitaires et de
propriétés avec couverture (≥ 80 % des branches), recherche de secrets, failles connues des dépendances,
rattachement de chaque composant de `versions.lock` à un ADR. L'intégration continue ajoute la mutation
(≥ 80 % de mutants tués), l'inventaire logiciel (SBOM) et la matrice exigence → test, publiés comme preuves.

## Règles

- Contrat, puis test, puis code (ENG-02, ENG-04). Un test cite l'identifiant qu'il vérifie.
- Une exigence n'est « faite » que si un test qui la cite passe (méthode T) ou si sa preuve est signée par
  le MOA (méthodes I, D, A). Les lignes « Validé par » et « Approuvé par » ne sont jamais remplies par
  l'agent.
- Dépendances : versions exactes, fichier de verrouillage commité ; toute faille connue bloque ; une
  dérogation est datée, motivée et expire (`osv-scanner.toml`, SEC-05).
- Composant nouveau ou version majeure : ADR dans `docs/adr/` (ENG-01) ; `versions.lock` régénéré par
  `infra/versions/relever.py`.
- Aucun secret dans le dépôt (ENG-10) : `gitleaks` à chaque porte ; `.env` et `secrets/` ignorés et
  illisibles par l'agent.
- Sécurité : conçue et testée dès maintenant ; conforts de développement listés et verrouillés au lot L6
  (`docs/securite/verrouillage.md`).

## Fichiers protégés

Le TDR, `.claude/`, `tools/trace.py`, `tools/reqlib.py`, `plan/exigences.csv`, `plan/tdr.sha256` et
`Makefile` ne sont pas modifiables par l'agent (règles de permission et hook `guard.py`). Toute
modification passe par une demande de fusion relue par le MOA (`.github/CODEOWNERS`). Une révision de la
matrice est proposée dans `plan/revision_matrice.csv`.

## Protection de la branche principale (action du MOA)

Dans GitHub, réglages du dépôt, règles de branche pour `main` : exiger une demande de fusion, la revue des
propriétaires de code, le succès du contrôle `verifier / porte`, interdire la poussée forcée et la
suppression. C'est, avec le bac à sable et l'absence d'identifiants de production, la seule frontière réelle
(plan §4).
