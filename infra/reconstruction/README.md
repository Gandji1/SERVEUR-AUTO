# Lot de reconstruction et mises à jour hors ligne (T3-11 : AUT-13, AUT-14, BAK-10, ENG-13, OBS-08)

| Fichier | Rôle | Preuve |
|---|---|---|
| `lot.py` | fabriquer, vérifier (signature cosign puis empreintes), appliquer (un domaine à la fois, santé, annulation), retour arrière, attestation de banc | `tests/infra/reconstruction-lot.test.ts` (cosign réel, clés d'essai, mutations) |
| `reconstruire.py` | machine vierge : garde réseau, lot, `restic restore --verify` avec le restic DU LOT, contrôle sha256, budget 24 h, rapport chronométré | `tests/integration/reconstruction-banc.test.ts` (conteneur `--network none`, restic réel) |
| `produire-lot.sh` | chaîne de construction (ENG-13) : fabrique, signe, banc sans réseau, attestation ; non publiable sans banc passé | idem |
| `conservation.py` | deux lieux, lot identique et valide, parts conformes à leur empreinte (jamais la part), vérification ≤ 92 jours (BAK-10) | `reconstruction-lot.test.ts` |
| `reconstruire-machine-vierge.sh` | point d'entrée sur machine vierge réelle (support monté) | **non vérifié** (matériel, PXE) |

Support d'installation attendu (hors lot, car nécessaire pour VÉRIFIER le lot) : `outils-amorcage/cosign`, `cle-moa.pub`, `python3`,
`lot/`, `sauvegarde-deconnectee/` (dépôt restic local, BAK-05), `secrets/mot-de-passe-restic` (issu des parts de Shamir, CNT-02).
La sauvegarde doit porter à la racine du chemin sauvegardé un `SHA256SUMS` (format `sha256sum`) : sa production par le moteur de sauvegarde reste à faire.

Sémantique : lot plus ancien que celui du domaine = refusé ; même lot réimporté = sans effet ; retour arrière sur un niveau.

NON VÉRIFIÉ (ENG-07, jamais simulé) : machines vierges physiques, démarrage PXE, installation de l'image système, jonction k3s, temps ≤ 24 h
sur matériel (le chronométrage du banc conteneur ne prouve que la logique), supports déconnectés et vérification trimestrielle sur site.
