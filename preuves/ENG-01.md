# ENG-01 — Tout composant nouveau ou changé exige un ADR versionné

Méthode : I (inspection). Ticket : T0-01 (règle), T0-02 (contrôle automatique).

État au 2026-11-28 : les composants cités dans le TDR sans ADR sont recensés par l'erratum E-33, qui
attribue ADR-37 à ADR-52 ; les correctifs exacts des ADR-01 à ADR-36 sont figés dans `versions.lock`
(relevé reproductible `infra/versions/relever.py`). Le contrôle « chaque composant de `versions.lock` a un
ADR » sera exécuté par `make verifier` à partir du ticket T0-02.

Résultat : en cours — les ADR-37 à ADR-52 et le contrôle automatique restent à livrer (T0-02).
Validé par :
