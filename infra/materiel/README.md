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

Effacement cryptographique du support, retrait de l'inventaire, mention au registre de propriété, et
conservation de la preuve d'effacement. Un support qui ne peut pas être effacé est détruit physiquement.
