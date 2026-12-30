# SouverainNet : installer l'administration (version @VERSION@)

Archive `@ARCHIVE@`, construite depuis le commit `@COMMIT@`. Elle pose la plateforme (console `apps/web`, API, rôles
d'infrastructure) sur UNE machine, ou sur PLUSIEURS postes qui se partagent bases et données avec bascule automatique :
c'est le MÊME installateur partout, avec UN inventaire commun. Aucun code à écrire.

## Prérequis

- Machines Ubuntu 26.04 x86_64, accès `sudo`, horloge à l'heure, réseau de gestion. Vous les fournissez et les câblez
  (alimentation, disques, onduleurs : rien ici n'y touche). `python3` et `python3-yaml` sur chaque machine.
- Un registre d'images interne contenant les images figées (`IMAGES.txt`, par empreinte) et celles que vous construisez
  (API, panneau : `infra/images/construire.sh` ; passerelle : `infra/passerelle/construire.sh`). Leurs empreintes vont dans l'inventaire.
- Vos fichiers et valeurs : TOUT est listé dans `docs/exploitation/reglages.md` (nom, nature, obligatoire, défaut, où le saisir).

## Les 5 commandes

```
tar xzf @ARCHIVE@ && cd souverainnet-administration-@VERSION@
1. ./installer somme                                              # contrôle les sommes de l'archive
2. cp exemples/inventaire.exemple.yaml inventaire.yaml            # puis remplacer les valeurs (reglages.md §3, hors dépôt)
   ./installer valider inventaire.yaml                            # refuse un inventaire invalide, avec le motif
3. ./installer simuler inventaire.yaml --machine <nom>            # montre ce qui serait fait, ne change rien, sans réseau
4. sudo ./installer poser inventaire.yaml --machine <nom>         # somme, preflight, puis rôles ; idempotent, reprenable
5. ./installer verifier inventaire.yaml --machine <nom>           # services, ports, DNS, HTTPS, API (OK / ECHEC / IGNORÉ)
```

`./installer preflight inventaire.yaml --machine <nom>` contrôle la machine seule (verdict PRÊT, PRÊT AVEC ALERTES, REFUSÉ).
`--laboratoire` abaisse les seuils pour un essai et l'écrit dans le verdict. Une sonde IGNORÉE n'est pas une preuve.

**Plusieurs postes** : copiez l'archive et le MÊME `inventaire.yaml` (exemple : `exemples/inventaire.exemple-multipostes.yaml`)
sur chaque poste, déposez vos fichiers dans `/etc/souverain/secrets`, montez les partitions déclarées, puis lancez les
commandes 3 à 5 sur chaque poste, socles d'abord, serveurs de contrôle ensuite (ordre : `docs/exploitation/installation-multi-postes.md` §3).
Les rôles de grappe sont posés une fois par région depuis un serveur de contrôle.

**Ajouter une machine plus tard** (sans l'inventaire complet des autres) : `./installer jeton-jonction` (serveur de contrôle), `./installer joindre` (nouvelle machine),
`./installer admettre-machine`, `./installer retirer-machine`, `./installer machines`. Pas à pas, format du code et limites : `docs/exploitation/ajouter-une-machine.md`.

## Désinstaller

`sudo ./installer desinstaller inventaire.yaml --role <rôle> --simuler`, puis sans `--simuler`. Les secrets, les données et les
paquets sont gardés ; `--purger-donnees --confirmer-destruction` supprime les données du rôle (dns, passerelle).
`--revenir dernier` annule la dernière exécution. `serveur-controle` et `noeud-travail` se retirent par `docs/exploitation/noeuds.md`.

## Rôles que cette archive sait installer

@ROLES@ (liste lue dans l'archive : `./installer roles`).

## Signature des archives (par le MOA, avec SA clé : rien n'est signé ici)

L'archive porte `SHA256SUMS` et `MANIFESTE` ; le dossier de livraison porte aussi `SHA256SUMS` (sommes des deux archives).
Vérifier la réception : `sha256sum -c SHA256SUMS`. Signer, sur votre poste de signature (clé `cosign.key` à vous, jamais ici) :

```
cosign sign-blob --yes --tlog-upload=false --use-signing-config=false --new-bundle-format=false \
  --key cosign.key --output-signature SHA256SUMS.sig SHA256SUMS
cosign verify-blob --key cosign.pub --signature SHA256SUMS.sig \
  --insecure-ignore-tlog=true --new-bundle-format=false SHA256SUMS
```

(`./installer somme` prouve que l'archive est intacte ; seule la signature prouve qu'elle vient de vous.)

## Hors connexion Internet des sites déployés

Chaque client choisit, au déploiement de SON site, que le site s'ouvre sans Internet après une première visite en ligne (désactivé par
défaut) : option `horsConnexion` du portail (« Déposer du code »), de la console (écran Applications), de `souverain-agent publier
--hors-connexion=lecture` ou du fichier `souverain.yaml` (`spec.offline`). Un site statique n'a rien à coder : la plateforme ajoute
elle-même l'enregistrement. Pour que cela fonctionne, la passerelle doit connaître l'amont de l'API (`acces.amontApi` de la
configuration des passerelles) : elle relaie alors `/_souverain/sw.js`, `/_souverain/hors-connexion.js`, `/_souverain/politique` et
`/_souverain/actions` vers l'API pour les seuls sites concernés. Non livré : l'îlot local (T4-08) ; sites dynamiques : une balise à
ajouter par le site (décision du MOA en attente). Détail : `docs/exploitation/hors-connexion-au-deploiement.md`.

## Appareils d'administrateurs comme espace de stockage

Les appareils du MOA (Android, Linux, Windows, Mac) peuvent ajouter de l'espace à la grappe d'objets Garage, sans remplacer aucune des trois
copies sur trois zones de serveurs. Un point d'entrée par système, à la racine de l'archive : `installer-android.sh` (Termux),
`installer-noeud-linux.sh`, `installer-noeud-windows.ps1` (WSL2, fonction de Windows) et `installer-noeud-macos.sh` (Colima, moteur désigné
par le MOA). Tous : `controler`, `simuler`, `poser`, `verifier`, `desinstaller`. Exemple d'inventaire : `exemples/inventaire.exemple-postes.yaml`.
Les sommes du binaire Garage (amd64, arm64) sont à figer par le MOA dans `versions.lock` : sans elles, refus « version à figer par le MOA ».
Guide : `docs/exploitation/noeuds-stockage-appareils.md`.

## Poste d'amélioration (Claude Code ou autre assistant, sous contrôle)

Le dossier `poste-amelioration/` est le kit d'un poste d'administration où un assistant aide à améliorer le système : consignes
à placer dans la copie de travail, récupération d'un diagnostic SANS secret, dépôt de PROPOSITIONS de changement (jamais appliquées
seules : approbation humaine distincte), liste des portes. Lire `poste-amelioration/LISEZMOI.md` ; cadre complet :
`docs/exploitation/maintenance-assistee-par-ia.md`. Jamais sur un serveur de production.

## NON VÉRIFIÉ (ENG-07)

- Tout ce qui exige les machines réelles : démarrage des services par systemd, ports, TPM, disques, chiffrement, bascule réelle d'un poste.
- Keycloak réel (image sur quay.io), DKIM et messagerie sortante, grappe k3s à plusieurs serveurs, jonction des nœuds.
- Construction des images API, panneau et passerelle, et du `.jar` Keycloak : à faire chez vous, hors archive. Outil dnsdist : @DNSDIST@.
- Moteur de conteneurs (décision B7 : podman ou docker déjà présent ; l'installateur n'en installe pas).
- Les valeurs « à décider par le MOA » : `docs/exploitation/reglages.md` §5. Mode d'emploi complet : `docs/exploitation/livraison.md`, `installation.md`.
