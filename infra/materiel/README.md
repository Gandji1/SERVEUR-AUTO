# Matériel, inventaire et propriété (T1-02)

Le matériel n'est pas acquis : **aucune exigence de ce ticket n'est prouvée**. Ce dossier porte le format de
l'inventaire et la procédure de rapprochement, pour que le registre existe au premier jour de livraison.

| Exigence | Preuve qui compte | État |
|---|---|---|
| INF-01 | profil P1 au minimum en production ; un serveur seul reste au laboratoire | non vérifié (achat) |
| INF-02 | mémoire ECC, disques à protection d'alimentation pour les bases, interface de gestion isolée | non vérifié (achat) |
| INF-03 | inventaire complet : série, propriétaire, emplacement, disques, garantie, mise en service | gabarit prêt, aucune machine |
| INF-04 | une pièce de rechange critique disponible par site | non vérifié (achat) |
| INV-01 | toute machine appartient au MOA et reste sous son contrôle physique | non vérifié (analyse à signer) |
| JUR-09 | registre de propriété tenu, preuve d'INV-01 | gabarit prêt, aucune facture |

## Procédure de rapprochement physique (INF-03, JUR-09)

À exécuter à chaque livraison, puis une fois par trimestre :

1. Imprimer l'inventaire (`inventaire.yaml`) et parcourir les baies dans l'ordre des emplacements.
2. Pour chaque machine : lire l'étiquette du numéro de série, la comparer à l'entrée, relever les séries des
   disques par l'interface de gestion, vérifier que l'interface de gestion ne répond que sur le réseau
   « gestion » du plan d'adressage.
3. Noter tout écart (machine absente, série différente, disque remplacé) **sans corriger l'inventaire sur
   place** : l'écart est consigné, daté, puis tranché par le MOA.
4. Rapprocher chaque machine d'une facture au nom du MOA ; une machine sans facture est une violation
   d'INV-01, pas un écart d'inventaire : elle est retirée de la production.
5. Conserver la feuille signée dans `preuves/` (méthode I) ; l'inventaire seul ne prouve rien.

## Fin de vie (EXP-08)

1. **Avant** : le retrait de la machine de la grappe a suivi CLU-05 (cordon, vidange, reconstruction vérifiée des
   répliques, révocation des identités) — voir `docs/exploitation/noeuds.md`. Aucune machine n'est effacée tant que ses
   répliques ne sont pas reconstruites ailleurs.
2. **Effacement cryptographique** du support : destruction de la clé LUKS et de ses emplacements (TPM, Tang, repli
   Shamir, `infra/grappe/chiffrement-disques.md`), puis vérification que le volume ne s'ouvre plus. Un support qui ne
   peut pas être effacé est détruit physiquement. Aucun essai matériel n'a eu lieu : **non vérifié** (ENG-07).
3. **Preuve** : feuille signée sous `preuves/effacement/<machine>.md` (machine, série relevée sur l'étiquette,
   disques, méthode, date, résultat de la vérification). Le MOA la valide : cette feuille ne se remplit jamais à sa place.
4. **Inventaire et registre** : la machine sort de `machines` dans `inventaire.yaml` (INF-03) et entre dans
   `retirees` avec sa méthode, sa date et la référence de la feuille (JUR-09) ; `enregistrerFinDeVie`
   (`contracts/src/maintenance-noeuds.ts`) refuse la sortie sans référence de preuve. Les séries des disques retirés
   restent au registre.
5. La pièce de rechange consommée est remplacée (INF-04).
