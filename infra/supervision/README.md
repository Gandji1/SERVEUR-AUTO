# Supervision (T3-05, OBS-01 à OBS-06)

Banc : `banc/banc.sh creer|detruire` (conteneurs réels, réseaux Docker séparés). Essais : `tests/infra/supervision.test.ts`.

## Composants
- Prometheus + règles `prometheus/regles/alertes.yml` ; Alertmanager (`alertmanager/`) ; Alloy nœud (`alloy/noeud.alloy`).
- Journaux : Alloy (`alloy/journaux.alloy`) masque secrets et données de santé, écarte toute ligne sans locataire,
  puis pousse vers Loki (`loki/loki.yml`) avec l'identité de locataire (`X-Scope-OrgID`) : cloisonnement par locataire.
- Observateur extérieur (`observateur/`) : surveille Prometheus et Alertmanager, envoie par sa propre passerelle.
- Rapport mensuel et objectifs par classe : `rapport_mensuel.py`, `objectifs-classes.json` (TDR §8.5).
- Guides d'intervention : `docs/exploitation/guides/` (un par alerte critique, rejoué par un essai).

## Seuils
- Disque : 70 % moyenne, 80 % haute, 85 % critique ; nœud ou site injoignable : plus de 60 s (TDR §17.1).
- Conservation Loki : 30 j (`720h`, applications), 1 an (`8760h`, `{type="audit"}`) ; Loki affiche `30d` et `1y`.

## Non vérifié
- Modems GSM/SIM et alerte sonore locale (matériel, SVC-10) ; composant SMS à trancher par le MOA.
- Seconde liaison d'opérateur de l'observateur (le banc utilise un autre réseau Docker).
- Grafana : non déployé, pas d'affichage de tableau de bord.
- Durées de conservation réelles (30 j, 1 an) : seule la configuration chargée est prouvée ; rapport sur 30 jours réels non produit.
- Délai de 5 jours ouvrés du compte rendu après un vrai incident.
- Règles du TDR §17.1 ajoutées par OBS-01 (tableau ci-dessous) : prouvées uniquement par `promtool test rules`
  (`tests/infra/alertes-obs01.test.ts`, image Prometheus du banc) sur des séries injectées ; **source de la métrique non
  branchée : non vérifié** pour chacune, hors disque et `up`.
- **6 alertes critiques pas encore actives** : `BatterieSous20`, `LocalEauDetectee`, `LocalFumeeDetectee`, `QuorumMenace`,
  `QuorumPerdu`, `RemediationDisjoncteurDeclenche`. Leur guide n'est pas rejoué sur le banc ; OBS-06 exige ce rejeu pour toute
  alerte critique chargée. Leurs règles sont donc dans `prometheus/en-attente/critiques-en-attente-de-rejeu.yml`, NON chargé
  (prouvées par promtool seulement), à promouvoir dans `regles/alertes.yml` une fois le guide rejoué. Couverture §17.1 :
  17 alertes actives (hors disque et `up`) + 6 critiques en attente de rejeu : non vérifié.
- Une série totalement absente (sauvegarde jamais réussie, capteur muet) ne déclenche pas `SauvegardeAbsente26h` : non vérifié.

## Métriques attendues des exporteurs (OBS-01, TDR §17.1)
Noms choisis ici ; chaque ligne est une « métrique attendue de l'exporteur X », pas une métrique produite aujourd'hui.
Toutes portent l'étiquette `ressource`.

| Alerte (gravité) | Métrique attendue | Exporteur | Source |
|---|---|---|---|
| `TauxErreurs5xx` (moyenne) | `http_requests_total{job="sites",code,classe}` | Caddy / journal d'accès | non branchée : non vérifié |
| `QuorumPerdu`, `QuorumMenace` (critique, en attente de rejeu) | `quorum_membres_vivants`, `quorum_membres_requis` | exporteur de grappe | non branchée : non vérifié |
| `ReplicationEnRetard`, `ReplicaSynchroneAbsente` (haute) | `replication_retard_secondes`, `replication_replicas_synchrones` | exporteur de base | non branchée : non vérifié |
| `MemoireNoeud` (moyenne) | `node_memory_MemAvailable_bytes`, `node_memory_MemTotal_bytes` | exporteur de nœud | non branchée sur le banc : non vérifié |
| `TemperatureMateriel` (haute) | `temperature_materiel_celsius`, `temperature_materiel_seuil_constructeur_celsius` (`capteur`) | exporteur IPMI / capteurs | non branchée : non vérifié |
| `DnsEchecResolution`, `DnsSeriesDivergentes` (haute) | `dns_resolution_succes` (`nom`), `dns_series_divergentes` | sonde DNS | non branchée : non vérifié |
| `BatterieSous40` (haute), `BatterieSous20` (critique, en attente de rejeu) | `batterie_charge_pourcent` | exporteur d'onduleur (INF-09) | non branchée : non vérifié |
| `SauvegardeEchec`, `SauvegardeAbsente26h`, `ArchivageJournauxEnRetard` (haute, BAK-07) | `sauvegarde_dernier_statut`, `sauvegarde_derniere_reussite_timestamp_secondes`, `archivage_journaux_retard_secondes` | orchestrateur de sauvegarde | non branchée : non vérifié |
| `LocalTemperatureHaute`, `LocalHumiditeHorsPlage` (haute) | `local_temperature_celsius`, `local_temperature_seuil_constructeur_celsius`, `local_humidite_pourcent` | capteurs du local (INF-18) | non branchée : non vérifié |
| `LocalEauDetectee`, `LocalFumeeDetectee` (critique, en attente de rejeu) | `local_eau_detectee`, `local_fumee_detectee` (0/1) | capteurs du local (INF-18) | non branchée : non vérifié |
| `GroupeElectrogeneEssaiEchoue`, `GroupeElectrogeneCarburantBas` (haute) | `groupe_electrogene_dernier_essai_mensuel_succes` (0/1), `groupe_electrogene_autonomie_carburant_heures` | contrôleur du groupe | non branchée : non vérifié |
| `DomaineAmorcageExpirationProche`, `CertificatAmorcageExpirationProche` (haute) | `domaine_amorcage_expiration_timestamp_secondes`, `certificat_amorcage_expiration_timestamp_secondes` | sonde de domaines et certificats (AUT-16, PKI-11) | non branchée : non vérifié |
| `RemediationDisjoncteurDeclenche` (critique, en attente de rejeu) | `remediation_disjoncteur_ouvert` (0/1) | moteur de remédiation (AUT-09) | non branchée : non vérifié |
