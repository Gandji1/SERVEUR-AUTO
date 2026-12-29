# Priorités P0 demandées par le MOA (2026-12-29)

Ce document est une **demande du MOA transcrite**, pas une preuve et pas un erratum. `plan/exigences.csv` est protégé : les nouvelles
exigences ci-dessous ne s'y ajoutent qu'après un erratum signé par le MOA (« Approuvé par » reste vide, ne jamais le remplir).
Tout ce qui n'est pas lu dans un fichier cité ou exécuté est « non vérifié ».

## P0-1 — Administration totalement configurable, et évolution du code sans arrêter les sites hébergés

### Demande (mots du MOA, résumés)
L'interface administrateur ou super-administrateur doit être **totalement configurable** et permettre de **travailler dans le code
et d'y créer des évolutions**. Quand une faiblesse est constatée, on ne doit **pas** devoir arrêter tous les sites hébergés : on doit
pouvoir corriger directement dans le code, avec Claude Code ou d'autres IA qui interagissent avec le code.

### Ce qui existe déjà (lu dans le dépôt, non éprouvé ici sauf mention)
| Besoin | Existant | Source |
|---|---|---|
| Migrations qui ne cassent pas l'ancienne version pendant la montée | Contrôle machine, versions N-1 et N simultanées sur PostgreSQL réel (24 essais) | ENG-09, `tests/integration/migrations-compatibles.test.ts` (branche `edmond/T3-14`, fusionnée) |
| Mise à jour progressive avec sonde et retour arrière | **Non faite** (APP-06 `a_faire`) : à prouver pour les applications des locataires **et** pour la plateforme elle-même | `plan/statut.csv` |
| Réglages d'exploitation | Registre unique `infra/installation/reglages.json`, généré en `docs/exploitation/reglages.md` ; les variables d'environnement de l'API sont des réglages de démarrage (changer = redémarrer l'API) | `docs/exploitation/variables-api.md` |
| Panneau d'administration | 15 entrées (Applications, Domaines, Données, Extensions, Facturation, Infrastructure, Sauvegardes, Sécurité, Services, Sessions…) mais **lecture et actions ciblées**, pas de réglage global éditable ni d'espace de développement | `apps/web/src/ecrans/*` |
| Séparer le plan de contrôle des sites hébergés | Principe INV-08 (autonomie régionale) ; les sites sont des applications de locataires sur la grappe. Qu'un arrêt de l'API ne coupe aucun site n'est **pas prouvé** (INV-08 `a_faire`) | TDR §3.2 |
| Accès délégué à un agent (jeton à portée limitée) | Jetons d'API à portée limitée, expirables, révocables (API-05) | `tests/integration/api.test.ts` |
| Garde-fous contre la production | Interdits du projet (ENG-10), `.claude/hooks/guard.py` | `CLAUDE.md` |

### Ce qui reste à faire, dans l'ordre
1. **Erratum à faire signer** (D) : nouvelles exigences « administration configurable » et « évolution sans arrêt des sites »
   (`PLT-xx` à nommer par le MOA). Brouillon à écrire dans `docs/errata/` sans remplir « Approuvé par ».
2. **Réglages éditables par le super-administrateur** (A) : table `reglages_plateforme` (migration ≥ 0114, ADM-12 : `sans_secret`),
   routes `GET/PUT /settings` (`plateforme.configurer`), validation par schéma (`reglages.json`), journal d'audit (ADM-06),
   application **sans redémarrage** quand c'est possible, sinon redémarrage progressif, retour arrière à la valeur précédente.
   Écran « Réglages » dans le panneau. Essai : changer un réglage, constater l'effet sans interrompre un site d'essai en service.
3. **Plan de contrôle sans effet sur les sites** (A) : essai qui arrête l'API (et le panneau) pendant qu'un site d'essai répond ;
   le site continue de répondre (INV-08). Si ce n'est pas vrai, c'est le premier défaut à corriger.
4. **Évolution de la plateforme à chaud** (A) : déploiement progressif de l'API et du panneau (deux instances, sonde de
   disponibilité, retour arrière automatique), sur le modèle d'APP-06 et ENG-09 déjà éprouvé pour les migrations. Essai :
   publier une version N+1 pendant des requêtes continues, zéro requête perdue ; version N+1 défectueuse : retour à N.
5. **Espace de travail pour agents** (A) : parcours « faiblesse constatée → branche → banc d'essai → portes → déploiement
   progressif », exécutable par Claude Code ou une autre IA avec un jeton à portée limitée, **jamais directement en production**
   (ENG-10). Document `docs/exploitation/evolution-du-code.md` et commande unique qui enchaîne les portes ; la production n'est
   touchée que par le déploiement progressif signé et réversible de l'étape 4.
6. **Vérification indépendante** (agent `verificateur`) avant tout passage en « fait ».

### Décisions du MOA nécessaires (ne pas trancher)
- Quel niveau de modification du code est permis depuis le panneau lui-même (lecture/édition de fichiers, ou seulement lancement
  du parcours de l'étape 5) ?
- Qui signe un déploiement à chaud (une personne, deux personnes ?).
- Les IA autorisées et la portée de leurs jetons.

## P0-2 — Le pont de courriel doit fonctionner dans les deux sens

### Demande
Le pont envoie des messages vers l'extérieur **et** permet à l'extérieur d'envoyer des messages à des boîtes hébergées chez nous
(le système est parallèle au réseau ICANN : sans pont, aucun échange avec les sites hors de l'écosystème). Le pont ne s'exclut pas.

### Ce qui existe (lu, essais de `tests/integration/pont-courriel.test.ts` non rejoués ici)
- Sortant : dépôt, réécriture en liste blanche, file persistante, DKIM, proxy de sortie, quotas, journal, arrêt d'urgence.
- Entrant : `routerEntrant` (`apps/api/src/domaine/pont-courriel.ts`) route tout message destiné à `alias@<domaine du relais>` vers la
  boîte interne, sans exiger un échange sortant préalable ; refus journalisés (alias inconnu, taille, pont fermé).
- DNS-10 conciliée : l'essai interdit toute table de boîte, avec pour seules exceptions exactes les trois tables du pont.

### Ce qui reste à faire
1. **Récepteur SMTP entrant** : aucun écouteur n'a été trouvé dans le dépôt (recherche, non vérifié) ; `routerEntrant` est une
   fonction sans porte d'entrée réseau. À écrire contre une interface (ENG-01 : aucun composant choisi sans décision), derrière le
   proxy et la machine du relais du MOA. Essai : un message SMTP réel arrive dans la boîte interne.
2. **Contrôles du courrier entrant** : SPF/DKIM/DMARC vérifiés, taille et débit limités, anti-abus ; refus journalisé.
3. **Adresses** : aujourd'hui une boîte interne a un alias dédié (`POST /bridge/aliases`). Décision du MOA : adresse publique
   lisible `utilisateur@domaine.<ext>` visible de l'extérieur ?
4. **Levée du verrou D33** (migration décidée par le MOA, qui modifie le test de `services-transverses.test.ts`) et signature d'E-36.

## Où reprendre (consigne au compte suivant)
Lire dans l'ordre : `CLAUDE.md`, `docs/suivi/reprise/note-pour-edmond.md`, **ce fichier**, `docs/suivi/reprise/retour-edmond.md`.
Le premier geste est écrit au §8 de `retour-edmond.md`.
