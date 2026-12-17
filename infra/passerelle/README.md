# Passerelles HTTPS (T2-05 : PKI-07, PKI-08, SEC-10)

Caddy + Coraza par région, configuration générée depuis le registre (`routes_passerelle`, `derogations_waf`) par
`apps/api/src/domaine/passerelles.ts` et appliquée par un planificateur (`demarrerPasserelles`, toutes les 30 s).

## Configuration d'environnement du plan de contrôle
- `SOUVERAIN_PASSERELLES_CONFIG` : fichier JSON des régions (cibles d'exécution, autorité ACME). **Obligatoire en profil
  prod** (le démarrage est refusé sans elle, comme `SOUVERAIN_DNS_CONFIG`) ; facultative en dev, où aucune passerelle n'est pilotée.
- `PASSERELLE_ACME_INTERNES` : répertoires ACME internes (DNS-18). Une autorité qui n'y figure pas, à l'identique, est
  traitée comme publique : les noms des extensions alignées y sont écartés.

## Droits d'insertion sur `routes_passerelle`
0040 retire l'INSERT table entière au rôle applicatif (il ne pose ni `en_ligne_le` ni `niveau_crs`) ; 0044 rend les colonnes
ajoutées depuis (`hote_amont`, `statique`, `application_id`) : publication d'un site statique et pose des routes d'application.

## Approbation d'une dérogation : limite connue
- Route : `POST /api/v1/waf-derogations/{demandeId}/actions/approuver` (droit `derogation.approuver`, super_administrateur,
  approbation distincte). L'approbateur est le **principal authentifié** de la requête ; la route n'accepte aucun corps.
- **Limite** : la fonction SQL `approuver_derogation(p_demande, p_approbateur)` reçoit l'identité de l'application ; la base
  recontrôle que ce compte est actif, de la plateforme, super_administrateur et différent du demandeur, mais ne peut pas
  la lier à une authentification. Un code qui disposerait du rôle `souverain_app` (compromission de l'API) pourrait
  désigner un autre super_administrateur que l'appelant réel. L'attribution reste donc garantie par l'API et l'audit
  (`derogation.approuvee`, auteur = principal), pas par la seule base.
- La route de **demande** (`demanderDerogation`) n'est pas câblée en HTTP (aucun droit dédié dans `contracts/droits.yaml`) :
  non câblé.

## Plafond de durée des dérogations : à poser par le MOA
`parametres_derogation.duree_max_secondes` n'a aucune valeur par défaut (aucune source du TDR ni des errata ne la fixe).
Tant qu'elle n'est pas posée par le MOA (propriétaire des tables, hors rôle applicatif), toute approbation est refusée :
c'est voulu (échec fermé). La décision est consignée dans `docs/suivi/coordination.md` ; aucune valeur n'est choisie ici.
