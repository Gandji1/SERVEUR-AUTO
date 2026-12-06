# Service de résolution (T2-02)

§9.5 : registre (PostgreSQL) → réconciliateur → PowerDNS primaire **masqué** → secondaires par région
(transferts signés TSIG) → frontaux dnsdist (DoT 853, DoH 443, port 53).

| Fichier | Rôle |
|---|---|
| `pdns-primaire.conf`, `pdns-secondaire.conf` | Réglages PowerDNS 5.1 (ADR-10) ; valeurs `@…@` posées au déploiement |
| `service.yaml` | Topologie : points de résolution par région (DNS-12), réseaux locaux (DNS-14), débit (E-35) |
| `banc.sh` | Banc sur conteneurs réels, utilisé par `tests/integration/dns.test.ts` |
| `apps/api/src/domaine/zones-dns.ts` | Contenu des zones calculé depuis le registre ; suivi des séries ; topologie |
| `apps/api/src/domaine/reconciliation-dns.ts` | Réconciliateur idempotent (INV-05, INV-07) |
| `apps/api/src/domaine/dns-frontal.ts` | Configuration dnsdist calculée (jamais écrite à la main) |
| `apps/api/src/infra/powerdns.ts` | Adaptateur de l'API PowerDNS |

## Règles du frontal (dans l'ordre)

1. Limitation du débit par source hors réseau local (E-35).
2. Zone d'amorçage : servie à tous, y compris sur le port 53 public (CLI-02).
3. Zones SouverainNet : réseau local, ou DNS chiffré (853, 443) seulement (INF-05).
4. Tout le reste : `REFUSED`, sans annoncer de récursion (DNS-11).

Le frontal **remplace** le sous-réseau client (ECS) par l'adresse réelle du client : sans cela, un client
distant obtiendrait les adresses locales en se disant du réseau local (essai « DNS-14 », défaut injecté et
détecté).

## Constats sur PowerDNS 5.1.7 (gardés dans le code)

- Enregistrements Lua : `enable-lua-record-updates=yes` est exigé sur le primaire (écriture par l'API) **et**
  sur les secondaires (sinon le transfert est refusé).
- Le catalogue de zones n'est pas utilisé : les zones qu'il crée sur un secondaire n'héritent pas de la clé
  TSIG, leur transfert est refusé. Le réconciliateur déclare chaque zone sur chaque secondaire.
- TXT : un guillemet ou une barre oblique inverse ne peut pas être restitué ; la valeur est écartée avec son
  motif (bilan `ecartes`), sans bloquer la zone. Les octets hors ASCII sont écrits `\DDD`, forme canonique
  rendue par PowerDNS, pour qu'un second passage n'écrive rien.
- Un secondaire ne fait jamais expirer une zone : isolé, il sert la dernière version reçue (DNS-15 exige au
  moins 30 jours ; le SOA annonce 30 jours pour les autres logiciels).

## Exploitation

- Réconciliation : à chaque changement du registre, puis périodiquement ; le bilan signale les valeurs
  écartées, les zones orphelines (extension retirée : jamais effacées seules) et les secondaires injoignables.
- Divergence des séries > 5 min : alerte (`suivreSeries`, DNS-15). Rattrapage immédiat d'un secondaire
  revenu : `pdns_control notify <zone>` sur le primaire ; sinon au rafraîchissement du SOA (300 s).
- Contrôles de santé des passerelles : port 443, toutes les 5 s (réglage par défaut de PowerDNS).
- Mesures du banc (2026-12-04) : propagation registre → deux secondaires 1,5 s (notification explicite ;
  36 s sans elle) ; passerelle écartée en 1 à 7 s, région en 5 à 6 s, à ajouter à la durée de vie de 60 s.

## Mise en place du matériel — ce qui reste « non vérifié »

| Point | Pourquoi | Quand |
|---|---|---|
| Adresses publiques des points de résolution (`service.yaml`) | Attribuées par l'opérateur | Livraison des liaisons |
| Rapprochement passerelles ↔ inventaire | `infra/materiel/inventaire.yaml` encore vide | Inscription du matériel |
| Secondaire de la zone d'amorçage hors région (E-35) | Hébergeur à désigner par le MOA | Décision MOA |
| Écoute IPv6 | Le banc Docker est en IPv4 seule ; la configuration produite écoute aussi en IPv6 | Banc matériel |
| Domaine d'amorçage réel (`@DOMAINE_AMORCAGE@`) | D2 : domaine à acquérir | Acquisition |
| DNSSEC (DNS-16) | Analyse : `preuves/DNS-16.md`, à valider par le MOA | Validation MOA |

## DNS-14 : échec intermittent de l'essai — reste « en cours » (2026-12-06)

L'essai a reçu plusieurs fois une vue fausse : la région B, ou une seule passerelle de A, au lieu de l'ordre
déclaré. Une fois aussi, le client local a reçu les adresses publiques au lieu des adresses locales. Piste établie
pour le premier cas : chaque secondaire contrôle la santé des passerelles (`ifportup`) de façon asynchrone, et une
passerelle encore non contrôlée est tenue pour absente. Une précondition d'attente a été essayée puis retirée : elle
reprenait la requête même de l'assertion et pouvait masquer un mauvais ordre passager. Le cas « client local » n'est
pas expliqué. Plusieurs échecs ont eu lieu pendant qu'une autre exécution utilisait le même banc. À établir sur un
banc utilisé par un seul processus.
