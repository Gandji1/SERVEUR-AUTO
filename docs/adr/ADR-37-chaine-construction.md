# ADR-37 — Chaîne de construction et de vérification

Statut : accepté par délégation du MOA (2026-11-28), ratification attendue
Date : 2026-11-28
Source : erratum E-33

## Contexte

ENG-06 exige formatage, analyse statique, types, tests, mutation, sécurité et construction reproductible ; aucun outil n'était fixé.

## Décision

npm workspaces (fourni avec Node 26) ; TypeScript 6.0.3 strict — TypeScript 7 écarté car typescript-eslint 8.74 ne le prend pas en charge (<6.1.0) ; ESLint 10 + typescript-eslint (strictTypeChecked) ; Prettier ; Vitest 5 + couverture v8 (≥ 80 % des branches) ; fast-check (graine publiée) ; Stryker (≥ 80 % de mutants tués) ; Go 1.27 : gofmt, go vet, staticcheck, govulncheck ; gitleaks (secrets) ; osv-scanner (failles, dérogations datées) ; syft (SBOM). Python 3 réservé à l'outillage du dépôt, jamais à l'exécution de la plateforme.

La version exacte est figée dans `versions.lock`.

## Écarté

pnpm, Jest, Biome (outil de plus sans gain), Trivy (même fonction qu'osv-scanner).
