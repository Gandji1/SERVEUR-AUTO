# Dépôts restic en ajout seul et séparation des identités (BAK-05, E-25 §1-3)

## Principe

La grappe n'écrit dans le dépôt restic du site de sauvegarde que par un **rest-server en ajout seul**
(`rest-server --append-only`). Dans ce mode le serveur accepte de **créer** un fichier et refuse (HTTP 403) de le
**supprimer** ou de l'**écraser** ; seuls les verrous (`locks/`) peuvent être retirés. La **purge** n'est pas faite par
la grappe : elle est exécutée sur le site de sauvegarde, par `purge_restic.py`, qui ouvre le dépôt sur le disque local
(aucun chemin réseau depuis la grappe).

| Identité | Où | Peut | Ne peut pas |
|---|---|---|---|
| `grappe` (utilisateur du rest-server) | grappe, mot de passe bcrypt dans le fichier htpasswd du serveur | créer des instantanés, des paquets, des index ; lire | supprimer, écraser (403), purger |
| compte de purge du site | site de sauvegarde seulement | `restic forget --prune` d'instantanés arrivés depuis plus que la rétention | n'a aucun accès réseau depuis la grappe |
| `sauv-instantanes`, `sauv-purge` (ZFS) | site seulement | voir `zfs-delegation.sh` | aucune identité de la grappe n'a de droit ZFS |

## Déploiement (à faire par l'exploitation, non vérifié ici)

```
rest-server --path /srv/sauvegarde/restic --append-only --htpasswd-file /etc/rest-server/ajout.htpasswd \
            --listen <adresse WireGuard du site>:8000 --max-size <quota du flux>
```

- Le fichier htpasswd est en **bcrypt** (`htpasswd -B`) ; l'essai automatisé utilise l'empreinte `{SHA}` seulement
  pour ne pas dépendre d'un outil absent de la machine d'essai.
- Le serveur n'écoute que sur l'interface WireGuard du site (INF-06) ; TLS selon la PKI du site (PKI-*).
- `--max-size` est le quota par flux (E-25 §3) : à dépassement le serveur refuse l'écriture (507) sans rien détruire.
- Un second processus ou la ligne de commande locale du site ouvre le même dossier pour la purge ; il n'est
  JAMAIS exposé à la grappe.

## Limites déclarées

- **Mot de passe du dépôt restic** : tout porteur d'une clé restic peut LIRE le dépôt. La « clé en écriture seule »
  d'E-25 §2 n'existe pas dans restic : la confidentialité d'une grappe compromise repose sur le chiffrement `age` des
  manifestes et des autres flux (BAK-04), pas sur la clé restic. À trancher par le MOA (voir coordination.md).
- **Garage** (dépôt S3 des sauvegardes `age` et des journaux PostgreSQL) : le contrôle d'accès par clé de Garage
  distingue lecture, écriture et propriétaire ; il n'est **pas vérifié** ici qu'une clé « écriture » ne peut pas supprimer
  ou écraser. Tant que ce n'est pas établi, l'immuabilité de ces objets repose sur les instantanés ZFS du site et sur
  le refus d'écrasement du moteur (`deposerUneFois`), pas sur la clé.
- **ZFS réel** et **site de sauvegarde physique** : NON VÉRIFIÉS (aucun ZFS ni machine de site ici, ENG-07). Les scripts
  `zfs-delegation.sh` et `zfs-instantanes.sh` ont un mode `--dry-run` ; leur texte est contrôlé par un test, pas leur effet.
- **Copie déconnectée hebdomadaire** (BAK-05, E-25 §7) : non traitée ici (matériel et exploitation).
