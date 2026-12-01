# Socle de site (T1-04) — simulation

`simulation.sh creer` démarre, sur un réseau Docker **interne** (aucune route vers Internet) et **sans grappe** :
deux socles (`socle-a`, `socle-b`, image `Dockerfile`, paquets figés dans `versions.lock`), le miroir d'images Zot
et un poste client. Essais : `tests/socle/socle.test.ts` (seconde phase de la porte).

| Exigence | Prouvé en simulation | Non vérifié (banc ou machines du MOA) |
|---|---|---|
| AUT-01 | deux socles portant temps, DNS interne, Tang, miroirs de paquets et d'images ; perte d'un socle sans interruption ; redémarrage sans intervention | alimentations distinctes, modems SMS (SVC-10), bastion (INF-06), miroir Forgejo, intermédiaire step-ca, DHCP en attribution réelle (configuration seulement validée) |
| AUT-02 / TST-31 | graphe `demarrage.yaml` sans cycle, socle sans dépendance (même indirecte) à la grappe ; socle démarré seul | — |
| AUT-03 | — | console hors bande (écran, clavier, série/IPMI isolé) : matériel |
| INF-08 / E-29 | heure servie par chaque socle, écart < 100 ms | récepteur GNSS + oscillateur, rejet d'un saut GNSS > 1 s, dérive ≤ 1 s / 72 h (TST-38, T3-12) |
| OBS-07 | paquet système et image installés depuis les miroirs, Internet injoignable (témoin) | miroir complet (paquets, images, dépendances npm/Go) et reconstruction d'une région (OBS-08, T3-11) |

Écarts propres à la simulation : référence de temps locale (orphelin) faute de GNSS ; miroirs en HTTP (TLS par
step-ca sur le banc) ; Zot sans authentification.
