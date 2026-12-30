# SouverainNet : installer le client (version @VERSION@)

Archive `@ARCHIVE@`, construite depuis le commit `@COMMIT@`. Elle contient l'agent de bureau (résolution des seules
extensions souveraines, sans télémétrie, sans icône), l'outil de signature pour VOTRE poste de signature, les paquets
D'ESSAI et le nécessaire pour fabriquer vos propres paquets. L'accès sans installation (navigateur seul) et le repli sous
blocage sont dans `docs/exploitation/acces-sans-installation.md` et `client-repli.md`.

**Cette archive est le KIT DU MOA, pas ce que reçoit l'utilisateur final.** L'utilisateur reçoit un seul petit fichier par système
(moins de 8 Kio ; dossier `utilisateur/` du dossier de livraison, modèles génériques aussi dans `clients/agent/installateur-leger/`).
Pour un paquet de votre construction : `bash clients/agent/installateur-leger/publier.sh <paquet> <url-de-votre-plateforme>`.
Guide : `docs/exploitation/client-installateur-leger.md`.

## Les commandes (Linux, paquet d'essai)

```
tar xzf @ARCHIVE@ && cd souverainnet-client-@VERSION@
./installer-client somme            # contrôle les sommes de l'archive
./installer-client paquets          # paquet qui convient à cette machine, paquets construits ou non
sudo ./installer-client installer   # installe le paquet d'essai, SANS activer le client (INV-03)
./installer-client verifier         # version, auto-test, état (sans réseau)
sudo ./installer-client desinstaller
```

L'exécutable installé est `/usr/lib/souverain-agent/souverain-agent` (hors de `PATH`). Activer, puis désactiver, est un geste explicite
et réversible : `sudo /usr/lib/souverain-agent/souverain-agent activer`, puis `desactiver`. N'activez PAS le paquet d'essai sur un
poste réel : il porte une clé d'essai et des adresses de documentation (`203.0.113.10`).

Contenu : `bin/` (agent Linux amd64 et arm64, Windows amd64, macOS amd64 et arm64 ; `souverain-signer-*`), `paquets-essai/`
(paquets construits : @CONSTRUITS@ ; ce qui n'est pas construit : `paquets-essai/NON-CONSTRUIT.txt`), `clients/agent/` (sources et
`paquets/construire.sh`), `docs/exploitation/`.

## Vos paquets, avec votre clé (poste de signature du MOA)

La clé privée de configuration ne quitte jamais votre poste de signature. Avec `bin/souverain-signer-<plateforme>` :
rédiger la configuration, `valider-configuration`, `signer -cle <votre-cle.pem>`, puis (Go requis, sources dans `clients/agent/`) :

```
bash clients/agent/paquets/construire.sh --cible tous --version @VERSION@ --sortie sortie \
  --cles cles-configuration.pem --configuration configuration.json --signature configuration.json.sig \
  --url-configuration https://<IP-passerelle>/configuration.json --url-mise-a-jour https://<IP-passerelle>/agent/manifeste.json
```

Détail et décisions : `docs/exploitation/client-agent.md`, `client-repli.md` (paquets N3 d'un parc administré). Réglages : `docs/exploitation/reglages.md`.

## Signature des archives (par le MOA, avec SA clé : rien n'est signé ici)

`sha256sum -c SHA256SUMS` à la réception (le dossier de livraison porte les sommes des deux archives), puis, sur votre poste de signature :

```
cosign sign-blob --yes --tlog-upload=false --use-signing-config=false --new-bundle-format=false \
  --key cosign.key --output-signature SHA256SUMS.sig SHA256SUMS
cosign verify-blob --key cosign.pub --signature SHA256SUMS.sig \
  --insecure-ignore-tlog=true --new-bundle-format=false SHA256SUMS
```

Signature de code des paquets (Authenticode pour le MSI, Developer ID et notarisation pour le PKG) : sur vos machines, avec vos certificats.

## NON VÉRIFIÉ (ENG-07)

- Chaîne Go : exécutables construits avec Go @GO_REEL@ ; `versions.lock` fige Go @GO_ATTENDU@ (écart à lever, décision du MOA).
- Windows (NRPT, `certutil`, installation du MSI), macOS (`pkgbuild` absent d'ici, `/etc/resolver`), Android (non livré), Firefox, Safari, appareils réels.
- Installation du rpm sur une vraie distribution RPM ; systemd-resolved réel (le conteneur d'essai n'a pas systemd).
- Les outils de paquetage (`rpm`, `msitools`, `pkgbuild`) ne sont pas figés dans `versions.lock` : décision du MOA.
