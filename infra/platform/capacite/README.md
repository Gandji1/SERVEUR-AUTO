# Capacité et priorités (T2-12)

CLU-10, CLU-11, CLU-15, CLU-16, CLU-17 et DAT-18 sont faites au niveau des calculateurs et des gabarits
(`contracts/src/{capacite,reservation,placement}.ts`), vérifiées de façon indépendante le 2026-12-07.

Réserves, à lever au moment du moteur (T2-11) et de la mise en place :
- aucun code de production n'appelle encore `admettreCreation`, `admettreAllocationStockage` ni `gabaritPod` ;
- les valeurs numériques des PriorityClass, les seuils (≥) et les nœuds ACTIF seuls comptés sont à ratifier par le MOA ;
- CLU-09 : étalement par zone en « DoNotSchedule » (écart 1, nodeTaintsPolicy Honor) pour les applications, PostgreSQL
  et MariaDB ; ordonnanceur RÉEL éprouvé sur grappe k3d (tests/grappe/placement-zones.test.ts : 3 zones = 3 nœuds et 3 zones,
  2 zones = 2 + 1). Non vérifié : Longhorn (réglages infra/platform/longhorn/, chart non installé), pods réels des opérateurs,
  perte réelle d'une zone. DÉCISION MOA : `replica-zone-soft-anti-affinity` (true retenu = repli faute de zones) ; nœud sans
  étiquette de zone non éligible (à exiger à l'inscription, CLU-01) ;
- PRF-04 : mesure réelle iperf3 sur banc de conteneurs (tests/integration/mesure-montante.test.ts), stockage (migration 0050),
  routes GET /uplink-capacity et POST /uplink-measurements, panneau réel relié. Non vérifié sur matériel : le script n'a jamais
  tourné sur une liaison opérateur ;
- ordonnanceur réel (anti-affinité, priorités, préemption) : non vérifié sur banc.
