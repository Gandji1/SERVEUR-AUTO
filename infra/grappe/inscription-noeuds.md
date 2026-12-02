# Inscription, admission et quarantaine des nœuds (T1-06 : CLU-04, CLU-07, CLU-08, E-20)

Code : `apps/api/src/domaine/noeuds.ts` (machine `contracts/machines/noeud.json`), porte de grappe
`apps/api/src/infra/grappe-k8s.ts`, agent `apps/api/src/outils/agent-noeud.ts`, politique d'admission
`infra/grappe/admission-noeuds.yaml`. Preuves : `tests/integration/noeuds.test.ts`, `tests/grappe/grappe.test.ts`.

## Parcours

1. Jeton d'inscription (usage unique, 1 h, région et rôles) créé par un administrateur.
2. Inscription de la machine : jeton + empreinte de la clé d'endossement du TPM ; identité d'agent remise une fois.
3. Approbation : le super-administrateur recopie l'empreinte lue sur la machine ; elle doit être identique.
4. Adhésion : jeton d'amorçage k3s (1 h) remis une seule fois, après approbation seulement.
5. La machine rejoint avec la teinte `souverain.internal/non-admis` (NoExecute) et l'étiquette d'identité,
   **imposées par la politique d'admission du plan de contrôle** ; le réconciliateur lève la teinte quand le nœud
   est prêt sous son identité.
6. Signal de vie toutes les 10 s, inventaire chaque heure (alerte au-delà de 2 h) ; injoignable à 60 s ;
   quarantaine après 7 jours injoignable, sur décision, ou sur signal de sécurité (empreinte TPM changée).

## Constats en simulation (k3s v1.36.6)

- Un jeton d'amorçage **déjà utilisé** reste accepté après la suppression de son Secret.
- Un nœud supprimé de l'API se réenregistre aussitôt : son kubelet garde son certificat.

Défenses : la politique d'admission refuse tout enregistrement de nœud sans teinte de non-admission ni étiquette
d'identité (une machine hostile qui rejoue un jeton est refusée, essai réel) et interdit au kubelet de lever ses
teintes ; le réconciliateur isole et retire, à chaque cycle, tout nœud qui n'est ni un serveur ni une machine
approuvée sous ce nom et cette identité. La révocation passe d'abord par la base (identité d'agent), indépendante
de la disponibilité de l'API Kubernetes.

## Non vérifié

- Révocation du certificat du kubelet : identités de nœud courtes (24 h) prévues par l'erratum E-18.
- Renouvellement effectif des secrets exposés par un nœud en quarantaine : seul le drapeau
  `renouvellement_requis` est posé ; la rotation dépend de chaque secret (applications, lot L2).
- Preuve de possession de la clé TPM (attestation) : l'empreinte est déclarée par la machine et comparée par un
  humain ; l'attestation relève du banc (T0-07, AUT-04).
- Ouverture de baie comme signal de sécurité : capteur matériel (INF-07).
- Lien entre l'étiquette d'identité et l'identité du kubelet : une machine détenant un jeton k3s encore accepté et
  connaissant le nom et l'identifiant d'un nœud en admission pourrait s'enregistrer avant lui ; risque résiduel
  fermé par les identités de nœud liées au TPM (E-18, attestation).
- Déploiement de l'agent sur les machines et application de la politique d'admission par l'installateur de
  production (aujourd'hui : simulation seulement).

## Révocation d'un nœud perdu ou volé (CLU-08)

Kubernetes n'a pas de liste de révocation de certificats : un kubelet qui garde le sien s'authentifie encore.
La révocation est donc imposée par le plan de contrôle, en deux temps.

1. **Écritures refusées.** Le réconciliateur réécrit à chaque cycle, depuis sa base (source de vérité,
   INV-05), la liste entière des identités révoquées — tout nœud en `QUARANTAINE` ou `RETIRE` — dans le
   ConfigMap `kube-system/souverain-identites-revoquees`. La politique d'admission
   `infra/grappe/identites-revoquees.yaml` refuse alors **toute écriture** faite par `system:node:<nom
   d'hôte>`, quelle que soit la ressource : le nœud ne peut plus se réenregistrer, ni modifier son objet
   Node, ni écrire quoi que ce soit. Sans cela, le réconciliateur retirait le nœud et le nœud revenait, à
   chaque cycle. Une réhabilitation (`reinstaller`) le retire de la liste au cycle suivant.
2. **Lectures coupées.** L'admission ne voit pas les lectures. C'est le retrait de l'objet Node qui les
   coupe : sans objet Node, l'autorisateur de nœuds de Kubernetes n'accorde plus à cette identité aucun
   secret ni aucune configuration. Propriété de Kubernetes, **non vérifiée ici** par un essai.

Preuves exécutées (`tests/grappe/grappe.test.ts`, « CLU-08 : identité révoquée ») : un nœud réel rejoint la
grappe, écrit sur son propre objet Node avec son propre certificat, puis, l'identité révoquée, la même
écriture est refusée avec le message de la politique ; réécrire la même liste ne change pas la version de
l'objet (idempotence) ; retiré, le nœud ne revient pas, et son mot de passe de nœud k3s a disparu. L'essai a
été vu en échec sans la politique. Côté plan de contrôle : `tests/integration/noeuds.test.ts`, « CLU-08 :
l'identité d'un nœud en quarantaine est imposée à la grappe ».

**Ce qui reste non vérifié pour CLU-08** : le renouvellement des secrets des applications qu'un nœud volé
pouvait lire. Le drapeau `renouvellement_requis` est posé, mais la rotation dépend de chaque secret
d'application (lot L2) ; la révocation du certificat lui-même relève des identités courtes d'E-18 (24 h) et
de la PKI du ticket T2-04. CLU-08 reste donc « en cours ».

### Piège d'environnement (simulation)

Le serveur d'API lit la liste de révocation par un informateur. Sur l'hôte de développement (cgroup v1,
limite d'inotify), cet informateur se périme : la liste est alors lue vide et plus rien n'est refusé, tandis
qu'une politique d'admission **sans paramètre** continue de refuser — c'est le signe du défaut. Redémarrer
les trois serveurs un par un, en attendant chaque fois `Ready`, rétablit l'application de la politique
(constat du 2026-12-02). Ce n'est pas un défaut du code : le même essai repasse aussitôt.
