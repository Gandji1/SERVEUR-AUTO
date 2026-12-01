# Rotation des clés de secrets (SEC-02, ADR-40)

## Chiffrement au repos de la grappe (k3s)

Une fois par an, et après toute exposition supposée d'un serveur de contrôle :

1. Sur un serveur de contrôle : `k3s secrets-encrypt rotate-keys`.
2. Attendre `Current Rotation Stage: reencrypt_finished` (`k3s secrets-encrypt status`).
3. Redémarrer le service k3s des **autres** serveurs de contrôle, **un par un**, en attendant que chacun soit
   `Ready` (quorum etcd conservé). Tant qu'un serveur n'a pas redémarré, il ne déchiffre plus les secrets
   (« no matching key was found for the provided AES transformer ») : constaté en simulation, T1-05.
4. Vérifier que `Server Encryption Hashes` est identique sur les trois serveurs.

Preuve en simulation : `tests/grappe/grappe.test.ts` (« rotation de la clé de chiffrement au repos »).

## Secrets versionnés (SOPS + age)

- Changement de destinataire (départ d'un serveur, nouvelle clé du coffre) :
  `sops rotate -i --add-age <nouvelle> --rm-age <ancienne> <fichier>` : nouvelle clé de données, l'ancienne clé
  age ne lit plus le fichier (preuve : même fichier de test, « SOPS + age »).
- Les anciennes versions restent lisibles dans l'historique Git avec l'ancienne clé : toute valeur exposée est
  **changée** à la source, pas seulement rechiffrée.

## Sur les machines du MOA

Non vérifié : à exécuter sur le banc puis en production (T2-06), par le MOA.
