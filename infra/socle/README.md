# Socle de site (T1-04) — simulation

`simulation.sh creer` démarre, sur un réseau Docker **interne** (aucune route vers Internet) et **sans grappe** :
deux socles (`socle-a`, `socle-b`, image `Dockerfile`, paquets figés dans `versions.lock`), un miroir d'images Zot par socle
et un poste client. Essais : `tests/socle/socle.test.ts` (seconde phase de la porte).

| Exigence | Prouvé en simulation | Non vérifié (banc ou machines du MOA) |
|---|---|---|
| AUT-01 | deux socles portant temps, DNS interne, Tang, miroir de paquets signé et miroir d'images ; perte d'un socle (Tang, noms, heure) ou d'un miroir d'images sans interruption ; redémarrage sans intervention | alimentations distinctes, modems SMS (SVC-10), bastion (INF-06), miroir Forgejo, intermédiaire step-ca, DHCP en attribution réelle (configuration seulement validée) |
| AUT-02 / TST-31 | graphe `demarrage.yaml` sans cycle, socle sans dépendance (même indirecte) à la grappe ; socle démarré seul | — |
| AUT-03 | — | console hors bande (écran, clavier, série/IPMI isolé) : matériel |
| INF-08 / E-29 | heure servie par chaque socle, écart < 100 ms | récepteur GNSS + oscillateur, rejet d'un saut GNSS > 1 s, dérive ≤ 1 s / 72 h (TST-38, T3-12) |
| OBS-07 | paquet système depuis un dépôt signé (falsification refusée), image depuis le miroir, dépendance npm depuis le registre de paquets de Forgejo (ADR-19) ; Internet injoignable (témoins) | dépendances Go (registre Go de Forgejo), miroir complet des versions figées et reconstruction d'une région (OBS-08, T3-11) |

Écarts propres à la simulation : référence de temps locale (orphelin) faute de GNSS ; miroirs en HTTP (TLS par
step-ca sur le banc) ; Zot sans authentification ; clé de signature du dépôt créée et détruite à la construction de
l'image (sur le banc : signature hors ligne par le MOA) ; heure de tous les conteneurs commune (l'écart mesuré ne
prouve pas la justesse d'une source indépendante).
