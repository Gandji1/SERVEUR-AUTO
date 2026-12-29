# SouverainNet — consignes

## Co-développement (à lire en premier si tu es la session d'Edmond)
Le chantier est mené à deux : un coordinateur (branche `ccr-5fc13b2f-msja0i`) et Edmond (branches `edmond/*`).
Si tu es la session d'Edmond, ou si l'utilisateur te demande de reprendre le relais : lis `docs/suivi/reprise/CONSIGNES-EDMOND.md`
et `docs/suivi/reprise/RELAIS.md` (l'ordre du travail en chaîne) **avant toute autre action** et exécute-les. Elles fixent l'ordre du travail, les lots qui te sont confiés, les plages de migrations,
les fichiers à ne pas toucher et le fichier de retour. Elles ne dérogent jamais aux sources, invariants et interdits ci-dessous.

## Sources, par ordre de priorité
1. Errata approuvés : docs/errata/ (signés par le MOA, ou « appliqué par délégation » : voir
   docs/errata/README.md ; ne jamais remplir « Approuvé par » ni « Validé par » à la place du MOA)
   et décisions : docs/decisions/registre.md
2. TDR : docs/tdr/SouverainNet_TDR_v2.1.md (lire la section utile, pas tout le fichier)
3. Plan : docs/PLAN_EXECUTION.md
4. Décisions : docs/adr/

## Commandes
- Porte complète : `make verifier`
- Porte d'un lot : `python3 tools/trace.py --porte L2`
- Installation (Node 26, Go 1.27 requis) : `make -f Makefile.projet setup`
- Portes séparées : `make -f Makefile.projet fmt|lint|typecheck|test|secrets|vulnerabilites|adr-versions`
- Mutation (≥ 80 %) : `make -f Makefile.projet mutation` ; SBOM : `make -f Makefile.projet sbom`
- Matrice exigence → test : `python3 -I infra/trace/publier_matrice.py` (build/matrice.csv)
- Versions figées : `python3 -I infra/versions/relever.py` ; contrôle ICANN : `infra/dns/verif-icann/`
- Tests sous `tests/` uniquement (vus par tools/trace.py) ; chaque test cite l'identifiant qu'il vérifie
- Images Docker : Docker Hub est saturé ici, utiliser `mirror.gcr.io/library/…` ou `public.ecr.aws/docker/library/…`

## Méthode
- Un ticket par session : `/ticket T1-05`. Fin de lot : `/porte L1`.
- « Fait » = exigence prouvée par un test exécuté (méthode T) ou une preuve signée.
- Ambiguïté, contradiction, composant à changer : arrêter et demander (ENG-11, ENG-01).

## Invariants (INV-01 à INV-09)
Machines du MOA uniquement ; résolution hors écosystème intacte ; aucun changement d'appareil sans
accord ; aucune écriture confirmée perdue ; une source de vérité ; une technologie et une couche de
réplication par fonction ; idempotence ; autonomie régionale ; accès de repli sans installation.

## Interdits
- Affaiblir, ignorer ou supprimer un test ; élargir un seuil sans ADR.
- Simuler une preuve de résilience (ENG-07).
- Toucher à la production, à des secrets réels ou aux clés (ENG-10).
- Déclarer réussi ce qui n'a pas été exécuté : écrire « non vérifié ».
