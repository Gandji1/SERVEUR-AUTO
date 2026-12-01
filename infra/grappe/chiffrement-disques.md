# Chiffrement des disques des nœuds (SEC-03, AUT-04, ADR-25) — selon l'erratum E-04

**Statut : non vérifié.** Aucun essai n'a été exécuté : la preuve exige TPM 2.0, démarrage sécurisé et deux
serveurs Tang sur le banc ou les machines du MOA (machines du MOA uniquement, INV-01). La simulation Docker de
T1-05 ne peut pas la produire.

## Nœuds de grappe

1. LUKS2 sur tout disque de données et système. Liaison Clevis par politique **imbriquée** :

   ```json
   {"t":2,"pins":{"tpm2":{"pcr_bank":"sha256","pcr_ids":"7"},"sss":{"t":1,"pins":{"tang":[{"url":"http://tang-a.site.souverain.internal:7500"},{"url":"http://tang-b.site.souverain.internal:7500"}]}}}}
   ```

   Le TPM est toujours requis ; un seul des deux Tang suffit. Si la version figée de Clevis refuse
   l'imbrication : deux liaisons LUKS2, {tpm2 + Tang A} et {tpm2 + Tang B} (validation au prototype T0-07).
2. TPM 2.0 et démarrage sécurisé **obligatoires** : un nœud sans TPM est refusé à l'inscription (E-20).
   PCR 7 ; rescellement automatique avant tout redémarrage intégré au processus de mise à jour (AUT-14).
3. Tang joignable **seulement** depuis le réseau de gestion (règle de pare-feu des socles) ; clés Tang tournées
   chaque année et après toute alerte d'ouverture de baie ; sauvegardées chiffrées (BAK-10).
4. Repli de Shamir : une phrase de passe aléatoire de **128 bits par nœud**, liée dans un emplacement LUKS2
   distinct, partagée **3 sur 5** (CNT-02) ; renouvelée après chaque usage ; reconstitution journalisée (SEC-14).

## Socles

Chiffrés, déverrouillés par **TPM seul** (PCR 7, plus PCR 11 si image unifiée), dans une baie fermée à clé avec
détection d'ouverture (INF-07). Risque résiduel écrit : le vol simultané d'un socle et d'un nœud ouvre ce nœud ;
la détection d'ouverture déclenche la rotation des clés Tang, qui invalide la liaison du disque volé.

## Preuve exigée (banc, tests citant AUT-04 et SEC-03) — à faire

| Essai | Attendu |
|---|---|
| Disque extrait, monté ailleurs | refus |
| Nœud hors du réseau de gestion | refus |
| Un Tang arrêté | ouverture sans saisie |
| Deux Tang arrêtés | refus, puis repli Shamir 3 sur 5 réussi et journalisé |
| Démarrage depuis un autre support | refus (PCR 7) |
| Mise à jour du noyau | redémarrage sans saisie (rescellement) |
| Requête Tang depuis le réseau des usagers | refusée |

Tickets : T0-07 (prototype), T1-04 (socle), T3-08, T3-11.
