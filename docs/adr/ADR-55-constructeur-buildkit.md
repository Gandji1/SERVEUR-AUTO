# ADR-55 — Constructeur d'images : BuildKit sans privilèges

Statut : proposé — décision de l'utilisateur du 2026-12-29, ratification du MOA attendue
Date : 2026-12-29
Ratifiée par :
Source : demande « on charge le code, ça prend le code et c'est appliqué » (dépôt de code, APP-03, APP-05, APP-09)

## Contexte

Un site dynamique (Node, PHP, Python…) ne tourne que s'il existe une image. Le dépôt de sources (formats zip, tar, tar.gz, dossier
ou fichiers) doit donc devenir une image sans que le locataire ne détienne de clé ni n'exécute de constructeur lui-même. Le TDR et
les ADR précédents ne fixaient pas ce constructeur (ENG-11) ; l'utilisateur l'a désigné.

## Décision

BuildKit **sans privilèges** (`moby/buildkit`, variante rootless, `buildctl-daemonless.sh`), exécuté comme Job Kubernetes dans
l'espace dédié `construction-sources` (infra/platform/construction/espace-construction-sources.yaml), image désignée par son
empreinte (`versions.lock`, section `[buildkit]`, SEC-11). Aucun autre constructeur (Kaniko, Buildah, Docker) n'est prévu.

Enveloppe du Job (domaine/construction-sources.ts, prouvée par tests/sources/construction-sources.test.ts) : aucun secret, aucun
jeton de compte de service, utilisateur 1000, capacités réduites à SETUID et SETGID (newuidmap), jamais `privileged`, gVisor
(APP-14), limites de processeur, mémoire, disque et durée, réseau fermé (DNS, stockage des sources en lecture, registre interne).
L'espace n'a pas le profil Pod Security `restricted` : BuildKit sans privilèges exige seccomp et AppArmor non confinés et
l'élévation pour `newuidmap` (essayé : sans cela le démarrage échoue). C'est la compensation par gVisor, le réseau fermé et
l'absence de secret qui porte la sécurité ; c'est un POINT DE DÉCISION du MOA.

Suite d'un Job réussi : empreinte lue au registre, analyse (SBOM, vulnérabilités), signature par la clé du MOA (APP-05,
publication-image.ts), puis déploiement chaîné (APP-06).

## Conséquences

- La version est figée dans `versions.lock` ; elle a été relevée sur `mirror.gcr.io` (même empreinte que Docker Hub, non
  recontrôlée sur Docker Hub, saturé) : le MOA la confirme ou la remplace.
- La construction réelle est vérifiée sous Docker (tests/sources/buildkit-reel.test.ts) ; sur la grappe et sous gVisor : NON VÉRIFIÉ.
- L'image du constructeur peut ne pas tirer de couches de base depuis Internet : les bases (`FROM`) viennent du miroir du MOA.

## Écarté

Kaniko (projet archivé), Buildah (exige plus de privilèges), construction dans le navigateur ou sur la machine du locataire
(le locataire ne détient aucune clé de signature).
