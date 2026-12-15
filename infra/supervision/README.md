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
- Alertes du TDR §17.1 sans source de mesure sur ce banc : non couvertes.
