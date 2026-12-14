# Moteur de déploiement (T2-11 : APP-01, 02, 03, 05, 06)

Code : `apps/api/src/domaine/{applications,deploiement,taches,source-deploiement,signature-image,construction}.ts`,
routes `/applications` dans `apps/api/src/http/serveur.ts`, câblage dans `apps/api/src/principal.ts`.

## Câblage de l'API (tout ou rien ; obligatoire en production)

| Variable | Rôle |
|---|---|
| `SOUVERAIN_REGISTRE_INTERNE` | hôte:port du registre interne tel que les nœuds le voient |
| `SOUVERAIN_REGISTRE_URL`, `SOUVERAIN_REGISTRE_CA` | accès de l'API au registre |
| `SOUVERAIN_CLES_SIGNATURE_IMAGES` | clés publiques admises (signatures au format cosign) |
| `SOUVERAIN_SYFT`, `SOUVERAIN_OSV_SCANNER`, `SOUVERAIN_OSV_BASE` | SBOM et analyse hors ligne |
| `SOUVERAIN_OSV_AGE_MAX_JOURS` | âge maximal de la base OSV : **obligatoire, aucune valeur par défaut** (à fixer par le MOA) |
| `SOUVERAIN_MODELE_ESPACE`, `SOUVERAIN_QUOTAS_DEFAUT` | modèle d'espace locataire, quotas par défaut |
| `SOUVERAIN_BANC_SANS_GVISOR` | essais seulement : jamais en production |

Convention d'image : le dépôt est `<identifiant de l'organisation>/<nom>` ; `metadata.organization` du manifeste est cet
identifiant. La charge utile de la signature doit porter `docker-reference` égale au dépôt.

## Non vérifié ou non livré

- `PorteDonnees` (sauvegarde avant migration, sauvegarde finale, migration) : aucune implémentation réelle (aucun
  mécanisme de sauvegarde PostgreSQL ou Garage n'existe dans le dépôt) ; les essais utilisent un enregistreur d'appels.
- Étapes du §10.1 sans composant livré : secrets, fournisseur DNS, Caddy et certificat, supervision, compte administrateur.
  Livrées : registre DNS des noms hébergés, `routes_application` vers `routes_passerelle`, base.
- Stockage des archives ZIP (`Moteur.archives`) : non câblé dans `principal.ts` ; la validation, elle, est branchée.
- Droits RBAC du plan de contrôle pour créer espaces et déploiements : non fournis par `infra/grappe/plan-de-controle.yaml`.
- Passerelle Caddy réelle : l'essai de bout en bout utilise un pod d'un espace étiqueté `souverain.internal/role=passerelle`.
- `revenir` et `restaurer` : 501 `ACTION_NOT_DELIVERED`.
