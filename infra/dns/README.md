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
  moins 60 jours selon E-23 ; le SOA annonce 60 jours pour les autres logiciels).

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

## DNS-14 : échec intermittent de l'essai — cause et correction (2026-12-07) — fait

Constat : l'essai recevait parfois une vue fausse, par exemple la région A pour un client distant (2026-12-07) ou
les adresses publiques pour un client local. Cause : PowerDNS ne lance le contrôle de santé (`ifportup`) d'une
passerelle qu'à la première question qui la cite. Tant que ce contrôle n'a pas abouti, il tient la passerelle pour
absente et saute à l'ensemble suivant. Chaque secondaire a ses propres contrôles, et le frontal répartit les
questions entre les deux. Les deux cas observés en découlent.

Correction : la préparation de l'essai ne pose plus aucune question d'amorçage (celles-ci ont été supprimées).
Les contrôles de santé sont lancés par la zone de santé (`ZONE_SANTE`, `zones-dns.ts`) : les frontaux l'interrogent
chaque seconde sur chaque secondaire, et sa réponse cite les passerelles de TOUTES les régions, ce qui lance le
contrôle de chacune dès le démarrage. L'essai attend ensuite deux intervalles (`lua-health-checks-interval=5`), puis
chaque assertion n'interroge qu'une fois (attente fixe, sans condition). Le banc est neuf à chaque exécution.

Exposition de la zone de santé : les secondaires la servent à tout client qui les interroge directement (c'est
la source de l'adresse « usagers » seulement si le réseau l'y laisse atteindre). PowerDNS Authoritative n'a pas de
liste d'accès par question (`allow-axfr-ips` ne vise que les transferts) : la restreindre aux seuls frontaux se
fait au pare-feu des secondaires (INF-05), hors de ce dépôt — non vérifié. Sans cela, la réponse reste une
constante (`127.0.0.1`, TTL 1), qui ne dévoile aucune adresse de passerelle ; `tests/integration/dns.test.ts`
(DNS-11) le constate. La zone est en `.invalid` : les frontaux la refusent aux clients (port 53 public).

En exploitation : juste après le démarrage d'un secondaire, la première réponse pour un nom peut sauter une région
saine pendant au plus un intervalle (5 s).

## DNS-01 : liste signée des extensions — réserve ouverte (2026-12-07)

Vérifiée de façon indépendante : conforme. Réserve : le document signé (`{"version":1,"extensions":[...]}`) n'a ni
numéro de série ni date ; une ancienne liste valablement signée peut donc être rechargée et redevenir « la
dernière chargée ». Limites : le chargement exige le rôle super-administrateur et ne crée aucune extension.
Corriger suppose de changer le format signé (numéro de série monotone refusant tout retour en arrière) : décision
à faire trancher par le MOA (ENG-11), avec un essai de rejeu. Non traité ici.

## DNS-14 : réserves de la vérification indépendante (2026-12-07)

Conforme avec réserve : 9/9 à l'exécution (4 exécutions de suite sans échec, avec la correction). Réserves, sans
effet sur l'exigence : le cas « ailleurs » (ordre déclaré) interroge directement le secondaire, sans passer par le
frontal ; le cas local ne forge pas de sous-réseau distant sur le port 53 du réseau local (le frontal remplace
de toute façon le sous-réseau client par l'adresse réelle). Le vérificateur a jugé l'essai, non relu le code source.

## DNS-04 : limites connues du registre des noms (2026-12-07)

- La base exige qu'un changement d'état d'un nom soit journalisé dans la même transaction (migration 0018) et que
  le journal soit en ajout seul. Elle ne recopie pas la machine : un rôle applicatif compromis pourrait écrire à
  la fois une ligne de journal et l'état. La machine reste écrite à un seul endroit (`contracts/machines/nom.json`) ;
  la trace du faux serait visible dans le journal et l'audit.
- Réactivation d'un nom en grâce suspendue : il retrouve une grâce ordinaire NEUVE (durée de grâce paramétrée),
  la machine ne disant rien d'un reliquat. À confirmer par le MOA si un reliquat est voulu.
