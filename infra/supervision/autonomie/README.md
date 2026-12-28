# Supervision d'autonomie (T3-06, OBS-09 à OBS-12)

Banc : `banc/autonomie.sh creer|detruire` (préfixe `AUT_PREFIXE`). Essais : `tests/infra/autonomie.test.ts` (banc complet, durée
de l'ordre de 25 min), `tests/infra/autonomie-indicateurs.test.ts` (décisions du §3.2), `tests/integration/actions-automatiques.test.ts`
(journal d'audit, PostgreSQL réel).

## Ce qui est prouvé, et ce qui ne l'est pas
- **Prouvé sur conteneurs réels** : collecte chaque minute et conservation 1 an (configuration chargée) ; règles de calcul (énergie utile,
  autonomie, écarts de recoupement) ; sondes de liaison (latence, perte) depuis l'intérieur ET depuis l'observateur extérieur, recoupées
  avec un minuteur indépendant et les compteurs de l'émulateur ; débit iperf3 (script de PRF-04) recoupé avec le débit réglé et les
  compteurs du noyau ; rapport mensuel avec les indicateurs ; journal d'audit → tableau Grafana.
- **ÉCRIT, non mesuré** : toutes les valeurs d'environnement et d'énergie du banc (`banc/mesure.sh`) et l'historique de 30 jours des
  indicateurs (blocs rétro-remplis). Ils prouvent le chemin et le calcul, jamais un capteur, un onduleur, une batterie, un groupe ni un
  wattmètre.
- **Non vérifié (matériel ou durée)** : capteurs du local (INF-18), onduleurs (INF-09), batteries, groupe, wattmètre indépendant,
  liaisons réelles des opérateurs (le banc émule), bascule automatique vers la liaison de secours (routage, OBS-10), débit continu sur
  liaison réelle, durée réelle d'autonomie (essai de décharge signé, E-08), 72 h sans humain (TST-38), 30 jours sans Internet (TST-44),
  reprise (TST-32), reconstruction (TST-33), relève (TST-48), économie (TST-47).

## Chaîne de collecte
| Source | Transport | Prometheus |
|---|---|---|
| Exporteurs d'environnement et d'énergie (modèle : `autonomie/modele-mesures.json`) | HTTP `/metrics`, contrôlé par `verifier_mesures.py` | `environnement-energie`, 60 s |
| Sonde Alloy/blackbox (intérieur : `alloy/liaisons-interieur.alloy` ; observateur : `alloy/liaisons-observateur.alloy`) | HTTP multi-cibles | `liaisons-interieur`, `liaisons-observateur`, 15 s |
| `mesure-montante.sh` (PRF-04) → `debit_vers_metriques.py` | fichier texte `/metriques/*.prom` (Alloy, collecteur textfile) | `fichiers-texte-autonomie`, `debit-liaisons-observateur`, 60 s |
| Journal d'audit → `apps/api/src/outils/exporter-autonomie.ts` | fichier texte | `fichiers-texte-autonomie` |
| Reprise, reconstruction, relève, économie | fichier texte (producteurs à venir : AUT-07, TST-33, TST-48, TST-47) | `fichiers-texte-autonomie` |

Prometheus doit tourner avec `--storage.tsdb.retention.time=1y` (OBS-09) ; ses fichiers `scrape/*.yml` et `regles-autonomie/*.yml` sont
chargés par `prometheus.yml` ; le déploiement de production de Prometheus n'existe pas encore dans le dépôt (non vérifié).

## Métriques attendues des producteurs sans exporteur de production
`reseau_local_disponible{ressource}` (0/1, réseau local en service) ; `reprise_application_duree_secondes{application}` ;
`reconstruction_duree_secondes` ; `releve_administrateurs_formes` ; `economie_modele_couts_publie`,
`economie_comparaison_factures_timestamp_secondes`, `economie_seuil_rentabilite_calcule` ; `liaison_debit_mbps{liaison,point_de_vue,sens}`.

## Tableaux de bord (Grafana, `grafana/tableaux/`)
`environnement-energie.json` (OBS-09, autonomie estimée), `liaisons.json` (OBS-10), `actions-changements.json` (OBS-12, source
PostgreSQL « Journal d'audit » : rôle `souverain_supervision` en lecture de la vue `supervision_actions`, migration 0056,
`journal-audit-lecteur.sql` ; mot de passe injecté par `GRAFANA_AUDIT_PASSWORD`, jamais dans le dépôt). Rendu visuel dans un navigateur :
non vérifié (les requêtes des tableaux sont exécutées par l'API de Grafana).

## Valeurs posées sans source, à valider par le MOA
Noms et plages du modèle de mesures ; tolérances de recoupement (consommation 10 %, température 3 °C, charge de batterie 5 points) ;
`LiaisonCoupee` après 1 min (4 sondes de 15 s) ; période des sondes (15 s) ; cibles et adresses des sondes de liaison ; rythme des
mesures de débit (intrusives) ; pour l'énergie, valeur retenue = charge horaire moyenne maximale de la fenêtre (rendement 0,9 et
profondeur de décharge 0,8 viennent de E-08) ; ce qui compte comme « intervention humaine » (toute écriture au journal d'audit d'une
session `oidc:`) ; « actions automatiques » = auteur `systeme:*` ou action `automatique.*` ; aucun seuil de dégradation de liaison
n'est posé (le TDR §17.1 n'en donne pas).
