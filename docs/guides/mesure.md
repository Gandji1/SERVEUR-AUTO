# Protocole de mesure de performance (T0-09 ; plan §8 ; TDR §22)

1. **Modèle ouvert** : arrivées à débit constant (`constant-arrival-rate`) ; un générateur qui attend les
   réponses masque les latences. Scénario : `lab/mesure/charge.js` (k6, à figer par ADR au ticket T6-01).
2. **Générateur distinct** du banc, vérifié non saturé (processeur < 70 %, aucune itération perdue).
3. **Consigner** : matériel, versions (`versions.lock`), configuration, jeu de données, graine, commit.
4. **Répétitions** : mise en température écartée ; au moins 5 exécutions identiques ; publier la médiane des
   95e et 99e centiles, la dispersion et l'intervalle de confiance ; jamais de moyenne de centiles.
5. **Composants d'abord** (disque `fio`, réseau `iperf3`, base `pgbench`, objets, DNS `dnsperf`), puis le
   système.
6. **Régression** (D30) : échec si un budget est franchi, ou si le 95e centile se dégrade de plus de 10 % avec
   des intervalles disjoints ; comparaison sur le même matériel seulement.
7. **Sous panne** : rejouer pendant une perte de nœud (PRF-02) et pendant une sauvegarde.

Charge de référence (§8.2) : 20 applications × 100 utilisateurs, une page de 1 Mo toutes les 30 s →
λ ≈ 66,7 pages/s, ≈ 533 Mbit/s sortants ; par la loi de Little, ≈ 33 pages en cours à 0,5 s par page.

Application de référence : `templates/reference/serveur.mjs` (page de 1 Mo, sondes, API idempotente).
Dispersion à mesurer entre 5 exécutions identiques sur le banc P0 : **non vérifié** (exige le banc).
