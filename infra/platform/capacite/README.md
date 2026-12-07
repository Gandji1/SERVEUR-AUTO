# Capacité et priorités (T2-12)

CLU-10, CLU-11, CLU-15, CLU-16, CLU-17 et DAT-18 sont faites au niveau des calculateurs et des gabarits
(`contracts/src/{capacite,reservation,placement}.ts`), vérifiées de façon indépendante le 2026-12-07.

Réserves, à lever au moment du moteur (T2-11) et de la mise en place :
- aucun code de production n'appelle encore `admettreCreation`, `admettreAllocationStockage` ni `gabaritPod` ;
- les valeurs numériques des PriorityClass, les seuils (≥) et les nœuds ACTIF seuls comptés sont à ratifier par le MOA ;
- CLU-09 : réglages Longhorn (infra/platform/longhorn/reglages.yaml) et répartition par zone des bases ajoutés,
  contrôlés par tests/infra/capacite.test.ts ; clés de réglage de la version figée et placement réel : non vérifié ;
- PRF-04 : affichage par région au tableau (démonstration : sorties iperf3 fabriquées ; réel : « — non mesuré ») ;
  `mesure-montante.sh` jamais exécuté sur une liaison réelle : non vérifié ;
- ordonnanceur réel (anti-affinité, priorités, préemption) : non vérifié sur banc.
