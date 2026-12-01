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
