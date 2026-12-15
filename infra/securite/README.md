# Sécurité d'exécution et correctifs (T3-13, SEC-04, SEC-12)

Essai : `flock /tmp/grappe.lock npx vitest run tests/securite/correctifs-detection.test.ts` (conteneurs `sec13-*`).

## SEC-04 — délais de correctifs
- `correctifs/delais_correctifs.py` : classe chaque faille d'un rapport `osv-scanner … --format json` (72 h critique exploitée
  selon le catalogue CISA KEV, 7 j critique, 30 j élevée, fenêtre mensuelle pour le reste), mesure l'âge, signale le dépassement
  (code 1) et écrit des métriques Prometheus. `correctifs/regles.yml` : alerte `CorrectifEnRetard`.
- Hypothèse à confirmer par le MOA : « fenêtre mensuelle » = fin du mois civil suivant la publication.
- Non vérifié : ingestion périodique réelle (aucune tâche planifiée ni collecteur de fichier de métriques déployé), correspondance
  « exploitée » hors KEV, durées réelles de 30 jours ; base de failles hors ligne (valeur de péremption : décision MOA en attente).

## SEC-12 — détection à l'exécution (Falco, ADR-33)
- `falco/regles-souverainnet.yaml` : shell dans un conteneur, lecture de secrets, écriture hors des volumes, connexion sortante inattendue.
- Vérifié : Falco 0.45.2 (image figée de `versions.lock`) charge et valide les règles.
- NON VÉRIFIÉ : détection d'un événement réel. Falco ne démarre pas dans ce banc : `libpman: unable to bump RLIMIT_MEMLOCK`
  (le conteneur n'a pas CAP_SYS_RESOURCE, `--cap-add SYS_RESOURCE` et `--ulimit memlock` refusés). Aucun événement simulé. À rejouer
  sur un nœud réel (noyau avec BTF, pilote moderne eBPF) ; liste des destinations, volumes et secrets à ajuster alors.
