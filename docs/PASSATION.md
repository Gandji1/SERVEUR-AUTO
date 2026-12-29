# Passation — reprise du projet SouverainNet par une autre session Claude Code

Tu reprends **exactement** là où la session précédente s'est arrêtée (dernier commit poussé : `b38c0cc` sur
`master` et `claude/elegant-goldberg-xlyv60`). Tu ne refais **rien** de ce qui est déjà fait, tu ne reviens
jamais en arrière, tu ne relances pas des tests déjà verts « pour voir ». Tu avances, vite et méthodiquement.

## 1. Règles de travail (obligatoires)

1. **Langue** : toutes les réponses à l'utilisateur en français, brèves, factuelles.
2. **Sources, par priorité** : `docs/errata/` et `docs/decisions/registre.md`, puis le TDR
   (`docs/tdr/SouverainNet_TDR_v2.1.md`, lire la section utile seulement), puis `docs/PLAN_EXECUTION.md`, puis
   `docs/adr/`. Lis `CLAUDE.md` en premier : ses interdits s'appliquent sans exception.
3. **« Fait » = exigence prouvée par un test exécuté** (méthode T) ou une preuve signée. Statuts dans
   `plan/statut.csv` ; contrôle : `python3 tools/trace.py` (et `--porte L1`). Chaque test cite l'identifiant
   qu'il vérifie et vit sous `tests/`.
4. **Vérification indépendante** : avant de passer une exigence à « fait », lance l'agent `verificateur` en
   arrière-plan, **une seule fois par lot**, avec un périmètre précis (exigences, commit, commande exacte). Ne
   marque « fait » que ce que son rapport juge suffisant. Corrige ses points bloquants en un seul lot.
5. **Rythme** : un lot = code + tests ciblés du lot seulement + commit + push. N'exécute la porte complète
   (`make verifier`) qu'une fois par lot, au repos (aucune autre exécution sur la grappe). Ne relance jamais
   une suite entière pour un échec d'environnement : identifie la cause, corrige, relance l'essai concerné.
6. **Commits** : poussés sur `master` **et** `claude/elegant-goldberg-xlyv60`
   (`git push -q origin HEAD:<branche>` pour chacune). Chaque message se termine par :
   `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` puis la ligne `Claude-Session:` fournie par ton
   propre environnement. Aucun identifiant de modèle dans le code ou les commits.
7. **Interdits** (`CLAUDE.md`) : ne jamais affaiblir, ignorer ou supprimer un test ; jamais élargir un seuil
   sans ADR ; jamais simuler une preuve de résilience ; jamais toucher production, secrets réels ou clés ;
   écrire « non vérifié » pour ce qui n'a pas été exécuté ; aucun secret ni clé privée dans le dépôt ; ne
   jamais remplir « Approuvé par » ni « Validé par » ; ne pas modifier `.claude/**`, `Makefile`,
   `tools/trace.py`, `docs/tdr/**`, `plan/exigences.csv`. Une migration commitée n'est jamais modifiée (contrôle
   d'empreinte) : on en ajoute une nouvelle.
8. **Ambiguïté, contradiction, composant à changer** : arrête et demande (ENG-11, ENG-01). Une dépendance
   externe, un invariant touché ou un seuil assoupli n'est **jamais** « appliqué par délégation »
   (`docs/errata/README.md`).

## 2. Environnement (pièges connus)

- **Docker s'arrête à chaque redémarrage du worker** : `infra/dev/docker.sh`, puis supprime les conteneurs
  `souverain-pg-test*` et `souverain-valkey-test*` restés en place. Keycloak d'essai : `souverain-keycloak-test`.
- **Docker Hub est saturé** : images par `mirror.gcr.io/...` (ou `public.ecr.aws/docker/library/...`), figées
  par empreinte ; `ghcr.io` et `codeberg.org` fonctionnent.
- **Proxy de sortie** : npm passe par un proxy ; pour joindre une adresse interne, utilise `--noproxy=<ip>`
  (npm) ou `curl --noproxy '*'`. Le dépôt Ubuntu externe peut renvoyer des 504 : reprises apt déjà en place.
- **Grappe simulée partagée** `souverain-grappe-essai` (k3d, 3 serveurs + 1 agent, keepalived sur chaque
  serveur, politique d'admission des nœuds) : `infra/grappe/simulation.sh creer` (idempotent). Hôte en cgroup v1,
  limite inotify : **une seule grappe à la fois**, jamais deux exécutions grappe en parallèle.
- **Socle simulé** : `infra/socle/simulation.sh creer|detruire` (réseau Docker interne sans Internet).
- **Contrôle de fin de tour** (hook) : il lance `make verifier`, qui dure plus que ses 540 s depuis l'ajout des
  simulations (`tests/grappe`, `tests/socle`), et peut recréer la grappe pendant tes essais. La séparation des
  simulations dans une cible dédiée a été **refusée** par le classifieur (surveillance) : ne la refais pas sans
  l'accord de l'utilisateur. Question en attente auprès de l'utilisateur : allonger le délai du hook
  (`.claude/settings.json`, qu'il modifie lui-même), ou autoriser la séparation.
- Commandes : porte `make verifier` ; correction de format `make -f Makefile.projet corriger` ; versions figées
  `python3 -I infra/versions/controler_adr.py` (tout ADR « version figée » a sa section dans `versions.lock`
  ou un renvoi dans `infra/versions/renvois.txt`).

## 3. État au moment de la passation

**26 exigences sur 287 « faites »** (`plan/statut.csv`). Lot L1 :

| Ticket | État | Reste à faire |
|---|---|---|
| T1-07, T1-08, T1-09 | faits (sauf ADM-03, ADM-05) | ADM-03 : lien par SMS (attend SVC-10) et procédure du support ; ADM-05 : sessions des locataires (D32) |
| T1-10 Panneau | **clos** (ADM-07, ADM-10 faits) | — |
| T1-05 Grappe | CLU-01, CLU-13, CLU-14, SEC-02 faits | **CLU-18** : PostgreSQL dédié par l'opérateur CloudNativePG dans la simulation (en cours, voir §4) ; **SEC-03** : banc (TPM + Tang), non vérifiable en simulation |
| T1-04 Socle | AUT-02 fait | AUT-01 (modems SMS, console, bastion, alimentations : matériel) ; AUT-03 (matériel) ; INF-08 (GNSS : matériel) ; **OBS-07** : paquets signés, images, npm et Go sans Internet **prouvés** (`tests/socle`, 10/10) — à faire vérifier, puis « fait » si le vérificateur l'accepte |
| T1-06 Nœuds | CLU-04, CLU-07 faits | **CLU-08** : révocation du certificat kubelet (identités courtes d'E-18) et rotation effective des secrets exposés (seul le drapeau `renouvellement_requis` existe) |
| T1-01, T1-02, T1-03 | non commencés | réseau, matériel, locaux : machines du MOA ; préparer configuration et procédures, marquer « non vérifié » |

Documents utiles : `infra/grappe/inscription-noeuds.md`, `infra/grappe/rotation-secrets.md`,
`infra/grappe/chiffrement-disques.md`, `infra/socle/README.md`, `docs/securite/secours.md`.

## 4. Prochaines actions, dans l'ordre

Mise en service pilote (brouillon, non validé par le MOA) : `docs/exploitation/mise-en-service-pilote.md`.

1. **CLU-18** (en cours, rien de commité) : images déjà tirées sur l'hôte
   (`ghcr.io/cloudnative-pg/cloudnative-pg:1.30.2`, `ghcr.io/cloudnative-pg/postgresql:18.6`, empreintes dans
   `versions.lock`). Les nœuds k3d ne tirent rien : importe les images par `ctr` comme la fonction `importer()`
   de `infra/grappe/simulation.sh`. Applique `infra/platform/cnpg/cnpg-1.30.2.yaml` (empreinte vérifiée), puis
   le `Cluster` de `infra/grappe/plan-de-controle.yaml`, et prouve dans `tests/grappe/grappe.test.ts` : 3
   instances prêtes sur 3 nœuds distincts, écriture confirmée relue après perte du primaire.
2. **Vérification groupée** (un seul agent) : CLU-18 et OBS-07 ; marque « fait » selon son rapport.
3. **CLU-08** : ce qui dépend d'E-18 reste « non vérifié » ; si faisable sans E-18, ordonnance réelle de la
   rotation des secrets exposés.
4. **T1-01 à T1-03** : configurations, inventaires et procédures préparés pour le banc, preuves « non vérifié ».
5. Porte L1 (`python3 tools/trace.py --porte L1`), puis lot **L2** selon `docs/PLAN_EXECUTION.md`.

## 5. Directive de l'utilisateur — Extension d'interopérabilité externe (Lot L5)

Texte de la directive, à conserver tel quel :

> **Directive : Extension d'interopérabilité externe (Lot L5)**
> Objectif : Ne pas modifier ni remplacer les exigences des tickets T5-03 et T5-04 (le socle interne 100 %
> autonome reste prioritaire et inchangé). Ajouter un module complémentaire isolé (External Interop Bridge)
> branché sur le proxy de sortie (T5-01) pour permettre les échanges bidirectionnels entre utilisateurs
> souverains (.bni) et utilisateurs de l'Internet classique (ICANN).
> Exigences à intégrer :
> E-mails (Extension T5-03) : Associer automatiquement à chaque boîte user@domaine.bni un alias externe
> user.domaine@<relais-mail>.com (MX/SPF/DKIM/DMARC). Le Bridge réécrit les en-têtes à l'envoi, conserve
> l'origine dans X-Souverain-Origin, route les réponses vers la boîte interne et place les messages sortants en
> file d'attente persistante (M4) en cas de coupure externe.
> Chat & Messagerie (Extension T5-03) : Conserver le chat interne chiffré (SVC-06) et ajouter un connecteur
> permettant à un correspondant externe d'échanger via un lien web invité temporaire (niveau N0, sans
> installation).
> Appels Audio/Vidéo (Extension T5-04) : Conserver WebRTC en local/îlot et déployer un relais média externe
> (TURN/SFU) permettant à un utilisateur souverain d'appeler un correspondant externe via un lien de salle
> éphémère ouvert dans un navigateur classique.
> Isolation & Anti-abus (T5-01 / T5-05) : Isoler ce Bridge dans un service dédié (sa panne ne doit jamais
> affecter le réseau interne) et appliquer des quotas stricts (rate-limiting) avec journalisation sur tout trafic
> sortant.
> Validation exigée :
> 1. Non-régression hors-ligne : Internet coupé, 100 % des e-mails, chats et appels internes fonctionnent sans
>    impact.
> 2. Interopérabilité : Test réussi d'un échange bidirectionnel (e-mail, chat et appel audio/vidéo) entre
>    @domaine.bni et un utilisateur externe.

**Comment l'intégrer sans casser les règles du projet :**

1. **Contradictions à lever d'abord** — la directive touche des décisions en vigueur :
   - **D7** (`docs/decisions/registre.md`) : « Courriel vers l'extérieur — toujours différé ; comptes sans
     courriel externe (E-24) » ;
   - **ADR-48** : Stalwart, « aucun relais externe tant que D7 est différé » ;
   - **T5-03**, preuve exigée : « Aucun relais vers l'extérieur » ;
   - **INV-01** (machines du MOA uniquement) et **INV-06** : un relais `<relais-mail>.com` et un relais média
     externe sont des dépendances externes ;
   - `docs/errata/README.md` : une dépendance externe n'est **pas** « appliquée par délégation ».
2. **Donc** : rédige un erratum `docs/errata/E-36.md` (gravité, texte cité, défaut, correction retenue = la
   directive ci-dessus, preuve exigée = les deux validations, tickets touchés T5-01, T5-03, T5-04, T5-05) et une
   décision dans le registre qui **remplace D7 pour le seul Bridge**, avec « Statut : décidé par le MOA
   (directive du 1er décembre 2026), signature attendue » et **« Approuvé par » vide**. Le socle interne
   (T5-03, T5-04) garde sa preuve « aucun relais vers l'extérieur » : le relais n'existe que dans le service
   Bridge, séparé, derrière le proxy de sortie (T5-01).
3. **Demande à l'utilisateur, en une question groupée et avant tout code du Bridge** : le domaine réel
   `<relais-mail>.com` et son hébergement (machine du MOA ? INV-01), le fournisseur ou la machine du relais
   média externe, l'ADR du composant de pont (passerelle de courriel, connecteur de chat invité, TURN/SFU
   exposé) — tout nouveau composant exige un ADR et une version figée.
4. **Calendrier** : c'est le lot **L5** ; il vient après L1 à L4 (`docs/PLAN_EXECUTION.md`). Ne le code pas
   avant T5-01 (proxy de sortie) ; en attendant, seuls l'erratum, la décision et la question au MOA sont faits.
5. **Exigences de réalisation** à reprendre dans l'erratum : alias externe automatique par boîte, réécriture
   des en-têtes avec `X-Souverain-Origin`, réponses routées vers la boîte interne, file persistante sortante
   (modèle M4, aucune écriture confirmée perdue, INV-04) ; lien invité temporaire N0 sans installation ;
   salle d'appel éphémère via TURN/SFU externe ; service isolé (sa panne sans effet sur l'interne, preuve par
   coupure), quotas stricts et journalisation de tout trafic sortant (T5-01, T5-05). Preuves : Internet coupé,
   100 % des courriels, chats et appels internes fonctionnent ; échange bidirectionnel réussi (courriel, chat,
   appel) entre `@domaine.bni` et un correspondant externe.

## 6. Première action en arrivant

1. `git pull` sur `master`, lis `CLAUDE.md`, ce fichier, `plan/statut.csv`.
2. `infra/dev/docker.sh` si Docker est arrêté.
3. Rédige l'erratum E-36 et la décision du §5 (sans signer), pose la question groupée à l'utilisateur, puis
   reprends le §4 point 1 (CLU-18) sans attendre la réponse.
