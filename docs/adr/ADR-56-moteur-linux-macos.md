# ADR-56 — Nœud de stockage sur Mac : Colima (Lima) comme moteur Linux

Statut : proposée — décision de l'utilisateur du 2026-12-30, à signer ; ratification du MOA attendue (cette proposition n'est PAS ratifiée)
Date : 2026-12-30
Ratifiée par :
Source : demande « les appareils d'administrateurs (Android, Windows, Mac, Linux) doivent pouvoir servir d'espace de stockage » ; question posée à l'utilisateur sur le moteur Linux des Mac, réponse « Colima / Lima (Recommandé) »

## Contexte

Un Mac d'administrateur peut ajouter de l'espace à la grappe d'objets (INV-06 : un nœud de plus de **Garage**, ADR-07, pas un nouveau type de stockage). Garage
n'existe pas en binaire macOS dans `versions.lock` ; le même binaire Linux (même version, même empreinte que `[garage]`) doit donc tourner dans une machine
virtuelle Linux. Aucun moteur de ce genre n'était dans le projet : c'est un **nouveau composant** (ENG-01, ENG-11), donc une décision.

## Décision proposée

**Colima**, qui s'appuie sur **Lima** (machine virtuelle Linux légère, ligne de commande, libre), désigné par l'utilisateur. L'inventaire le déclare
(`machines[].macos.moteur: colima`) ; toute autre valeur, ou l'absence de valeur, est **refusée** (code 9). Le script `installer-noeud-macos.sh` :
cherche `colima` et `limactl` sur le Mac au moment de l'installation (il n'installe et ne télécharge rien) et, s'ils sont absents, refuse en donnant la
commande à lancer (`brew install colima`, proposée au MOA, jamais exécutée par le script) ; lance un profil dédié `souverain` ; monte le dossier de
données déclaré (en écriture) et l'archive (en lecture) ; y fait tourner le rôle Linux `installer-noeud-linux.sh` ; pose un agent `launchd` qui relance la
machine virtuelle à l'ouverture de session. Les données vont dans le dossier macOS déclaré ; les métadonnées restent dans la machine virtuelle.

## Conséquences

- Nouveau composant sur les Mac des administrateurs (Colima, Lima, et un moteur de virtualisation de macOS) : versions à relever et à figer par le MOA avant tout usage réel ; **non figées ici**.
- Le port RPC de Garage (3901) doit être joignable depuis le réseau : redirection de port de Lima vers toutes les adresses, à vérifier sur un vrai Mac (`poste-joignable` de `verifier` échoue sinon).
- Les performances de fichiers partagés avec la machine virtuelle sont inférieures à un disque natif : à mesurer par le MOA. Un Mac qui s'endort est un nœud absent (tolérance par réplication).
- **NON VÉRIFIÉ sur un vrai Mac** : le script n'a été essayé que contre de faux `colima`, `limactl`, `launchctl` et `nc`.

## Écarté (comparaison dans `docs/exploitation/noeuds-stockage-appareils.md` §5)

Docker Desktop (licence, interface lourde), conteneurs natifs d'Apple (macOS récent seulement, jeune), Podman machine, UTM ou VirtualBox (machine virtuelle à gérer à la main), Garage compilé pour macOS (binaire non figé, composant non prévu).
