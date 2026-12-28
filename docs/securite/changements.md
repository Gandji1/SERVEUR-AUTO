# Changements et pré-production (EXP-05, EXP-06, TST-39, ENG-10) — limites connues

Ce document dit ce que la preuve couvre et ce qu'elle ne couvre pas. Rien ici n'est approuvé par le MOA.

## Ce que la base et l'API imposent
- Routes `/api/v1/changes…` et `/api/v1/freezes` : comptes de la plateforme seulement (jeton OIDC du realm plateforme) ;
  droits de `contracts/droits.yaml` relus sur les rôles actuels du compte à chaque requête. Jeton d'API, agent, système :
  401. La session du compte de secours (SEC-07, sans second facteur) n'écrit pas ici.
- Le demandeur, l'approbateur, le déclencheur et le déclarant d'un gel sont le compte authentifié (`oidc:<sujet>`), jamais
  un champ du corps (le contrat refuse tout champ inconnu).
- Approbation (migration 0046) : l'appelant ne donne que `approbateur_id` ; la base lit le sujet, vérifie le compte
  (realm plateforme, actif, hors compte de secours) et son rôle `super_administrateur` actuel, puis pose `approuve_par` et
  `role_approbateur`. Le contrôle demandeur ≠ approbateur porte sur l'identité lue en base.
- Urgence, risque élevé ou critique : deux approbateurs distincts, uniquement par `enhanced-approval`.
- Ces routes ne modifient jamais la production : elles portent la décision et sa preuve.

## Limite 1 — la preuve de pré-production est fournie par l'appelant
`POST /changes/{id}/preproduction-proof` enregistre des empreintes **saisies** (versions, états initial, après changement,
après retour arrière). La base refuse une preuve incohérente (retour arrière différent de l'état initial, versions
différentes, moins de trois machines prêtes, grappe qui n'est pas une pré-production, autre empreinte de changement),
mais ne peut pas vérifier que la mesure a eu lieu. Un compte autorisé (`changement.preproduction`) peut donc saisir
des empreintes cohérentes sans essai réel. La **mesure réelle** est `tests/grappe/preproduction.test.ts`
(`infra/preprod/preprod.sh`, grappe `…preprod` séparée, sous `flock /tmp/grappe.lock`) ; tant qu'elle n'a pas été exécutée
sur une grappe saine, la mesure est « non vérifiée ». Piste, non décidée : signer la preuve par l'outil de mesure.

## Limite 2 — journal chaîné des changements
- La chaîne (`journal_changements`) est un SHA-256 **sans clé** : qui écrit en propriétaire de la base, triggers levés,
  peut réécrire des lignes et recalculer toute la chaîne ; elle ne voit pas non plus la suppression de la dernière ligne.
- Ancre ajoutée : chaque entrée consigne son rang et son empreinte dans `journal_audit` (scellé, chaîné à part ADM-06 et
  copié hors site par `ancre-audit`). `verifierJournalChangements` renvoie `ancre` si une entrée consignée n'a plus sa
  ligne ou si son empreinte a changé : la troncature de la dernière ligne et une réécriture rechaînée sont vues.
- Reste non couvert : le même propriétaire retirant la dernière ligne des DEUX journaux avant que la copie hors site
  n'ait recopié l'audit (fenêtre entre deux copies), et la suppression d'entrées du journal des changements créées avant
  la migration (sans ancre). L'ancre hors site (`verifierAncre`) est la seule parade à ce niveau d'attaque.

## Vérification périodique du journal (EXP-06, défense en profondeur)
- `demarrer()` lance, toutes les 60 s (`Intervalles.changementsMs`), `verifierJournalChangements` (rangs, chaînage, contenu
  scellé, ancre dans `journal_audit`). Toute rupture est alertée aux astreintes (`SOUVERAIN_ALERTES_URL`) avec son rang et
  son motif ; une vérification qui échoue (base injoignable) l'est aussi. Aucune réparation automatique.
- Preuve : `tests/integration/changements-surveillance.test.ts` (altération d'une ligne par le propriétaire, triggers levés →
  alerte reçue par un récepteur HTTP réel ; tour retiré de `demarrer` → le test échoue).
- Limite : l'alerte se répète à chaque tour tant que la rupture persiste (pas de dédoublonnage) ; la parade contre un
  propriétaire qui réécrit les DEUX journaux reste la copie hors site de l'audit (limite 2).
