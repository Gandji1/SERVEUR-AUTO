# Poste d'amélioration — guide pas à pas

Un « poste d'amélioration » est une machine d'ADMINISTRATION (celle du MOA ou d'une personne de confiance) où l'on fait
travailler Claude Code, ou tout autre assistant, pour améliorer SouverainNet à partir de l'état réel de la plateforme.
Il fonctionne en LECTURE sur la plateforme et ne fait que PROPOSER : rien ne s'applique à la production sans approbation
humaine, et l'assistant n'a jamais accès aux serveurs, aux clés ni aux secrets (INV-01, ENG-10).

Ce dossier est indépendant de tout fournisseur : fichiers texte et scripts `bash` (+ `curl`, `python3`, `sha256sum`).

## Contenu
| Fichier                   | Rôle                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| `CLAUDE.md.exemple`       | consignes à placer à la racine de la copie de travail (règles, interdits, ce qui se lit/se propose) |
| `recuperer-diagnostic.sh` | télécharge le paquet de diagnostic sans secret (ou l'état, ou les changements) et contrôle son empreinte |
| `proposer-changement.sh`  | dépose une proposition de changement (jamais appliquée seule)                                      |
| `commandes-portes.txt`    | les commandes des portes à passer avant toute proposition                                          |
| `poste.env.exemple`       | modèle de configuration (adresse de l'API, chemin du fichier de jeton) — aucun secret              |

## Pas à pas
1. **Le MOA crée un jeton de poste** dans la console, écran « Maintenance », section « Postes d'amélioration » : un nom, les
   portées voulues (`poste:lire`, `poste:proposer`), une durée courte (24 h par défaut, 7 jours au plus). Le jeton
   `pst_…` n'est montré qu'une fois. Il s'agit d'un droit réservé au super-administrateur.
2. **Le jeton est déposé sur le poste** dans un fichier à droits 0600, hors de la copie du dépôt :
   `install -d -m 700 ~/.souverain && umask 077 && cat > ~/.souverain/jeton-poste` (coller le jeton, puis Ctrl-D).
   Ne jamais le coller dans une conversation avec l'assistant, un courriel ou un ticket.
3. **Configurer** : `cp poste.env.exemple ~/.souverain/poste.env`, y mettre l'adresse de l'API, puis `. ~/.souverain/poste.env`.
4. **Récupérer le diagnostic** : `./recuperer-diagnostic.sh`. Le fichier `diagnostics/diagnostic-<date>.json` ne contient aucun
   secret ; l'empreinte annoncée par le serveur est recalculée ici et doit concorder.
5. **Travailler** : copier `CLAUDE.md.exemple` en `CLAUDE.md` à la racine de la copie du dépôt, ouvrir l'assistant dans cette
   copie, sur une branche `amelioration/<sujet>`. Lui donner le fichier de diagnostic. Il propose un correctif et ses tests.
6. **Passer les portes** (`commandes-portes.txt`) : toutes vertes.
7. **Proposer** : exporter le correctif (par exemple `git diff main...HEAD > correctif.diff`), écrire une description, puis
   `./proposer-changement.sh --titre "…" --description-fichier description.txt --cible application --contenu correctif.diff
   --diagnostic-fichier diagnostics/diagnostic-<date>.json`. Le changement apparaît « demandé », origine « poste d'amélioration »,
   dans la console (écrans Maintenance et Autonomie).
8. **Décision humaine** : le MOA (ou la personne désignée) évalue, fait l'essai en préproduction, approuve — une autre personne
   que le demandeur —, puis déclenche par le circuit signé habituel. Le poste ne peut ni approuver ni appliquer.
9. **Révoquer le jeton** quand la session de travail est finie (même écran). Un jeton expiré ou révoqué est refusé aussitôt.

## Garanties et limites
- Le diagnostic est assemblé par le serveur : liste blanche de champs, masquage des jetons, clés, mots de passe, URL à
  identifiants et adresses privées. En cas de secret apparent dans un paquet : ne pas l'utiliser, prévenir le MOA.
- Chaque usage du jeton est inscrit au journal d'audit scellé (action, poste, heure).
- Ce qui n'est pas prouvé ici : le comportement de l'assistant choisi (ses réponses ne sont pas garanties) ; c'est pourquoi tout
  passe par des portes et une approbation humaine.
