# Réseau, adressage et bordure (T1-01)

Ce dossier porte la configuration préparée pour le banc. Les machines du MOA n'existant pas encore ici,
**aucune exigence de ce ticket n'est prouvée** : les essais de `tests/infra/reseau.test.ts` contrôlent la
cohérence des fichiers, jamais le comportement d'un équipement.

| Fichier | Objet | Exigences |
|---|---|---|
| `plan-adressage.yaml` | quatre réseaux logiques, un /16 par site, adresses fixes, deux seules plages dynamiques | INF-17, INF-12 |
| `flux-publics.yaml` | flux entrants admis en bordure, refus par défaut, services jamais publics | INF-05, SEC-01 |

## Ce qui est contrôlé par essai (méthode T, cohérence seulement)

- Le plan d'adressage déclare les quatre réseaux du §5.4 et n'empiète sur aucune plage réservée à la grappe
  (pods `10.42.0.0/16` et `fd42::/56`, services `10.43.0.0/16` et `fd43::/112`).
- L'attribution dynamique n'existe que pour le réseau local des usagers et les postes d'administration.
- Les adresses fixes sont uniques, dans la plage de leur réseau, et hors des plages dynamiques.
- Les flux publics admis correspondent exactement au tableau du §5.4 ; aucun service de la liste
  `jamais_publics` n'y figure.
- Le socle simulé emploie bien les adresses fixes du plan (`infra/socle/socle/site.zone`).

## Ce qui reste NON VÉRIFIÉ (banc ou machines du MOA)

| Exigence | Preuve qui compte | Pourquoi elle manque |
|---|---|---|
| INF-05, SEC-01 | balayage externe : seuls les ports du §5.4 répondent, sur chaque adresse publique | aucune adresse publique, aucun équipement de bordure |
| INF-06 | capture réseau : trafic entre nœuds chiffré ; administration par WireGuard puis SSH à clé matérielle | WireGuard inter-sites et clés matérielles : matériel du MOA |
| INF-11 | bascule du routeur puis du commutateur sous charge, sans perte de session | deux routeurs et deux commutateurs par réseau logique : achat (D20) |
| INF-12 | attribution DHCP réelle sur le réseau des usagers, résolution des noms de machines | validée en simulation seulement (`infra/socle`, AUT-01) |
| INF-17 | plan rapproché des adresses effectivement portées par les machines | machines absentes |

## Procédures de bascule (à exécuter sur le banc)

1. **Routeur de bordure.** Charge nominale en cours (T0-09). Couper l'alimentation du routeur actif.
   Attendu : reprise de l'adresse virtuelle VRRP (`10.X.0.3`) par le routeur passif, aucune session HTTPS
   rompue au-delà du délai de reprise déclaré, journal d'alerte reçu hors bande (OBS-03).
2. **Commutateur.** Débrancher un commutateur d'un réseau logique. Attendu : aucun nœud isolé, agrégats
   reformés, le quorum etcd conservé.
3. **Balayage externe.** Depuis une machine hors du site, balayer les 65 535 ports TCP et les ports UDP
   déclarés sur chaque adresse publique. Attendu : seuls les ports de `flux-publics.yaml` répondent.
4. **Chiffrement entre nœuds.** Capture sur le réseau `grappe` pendant un transfert : aucune charge utile
   en clair (INF-06, E-26).

Chaque exécution se consigne dans `preuves/` avec la date, l'opérateur et la sortie brute ; sans cela
l'exigence reste « non vérifié ».
