# Chiffrement des disques des nœuds (SEC-03) — procédure

**État : non vérifié.** Ne se prouve que sur les machines du MOA (T1-02) ; la simulation Docker n'a pas de disques.

1. Installation : partition système et données en LUKS2 (`cryptsetup luksFormat --type luks2 --pbkdf argon2id`).
2. Déverrouillage lié au matériel : TPM 2.0 scellé sur PCR 7 (démarrage sécurisé) avec `clevis luks bind -d
   <disque> tpm2 '{"pcr_ids":"7"}'`, plus une phrase de secours remise au coffre du MOA.
3. Redémarrage après coupure (INF-09, énergie) : le TPM déverrouille sans intervention ; si le TPM refuse
   (carte mère changée, démarrage altéré), la console hors bande (AUT-03) permet la saisie de la phrase de secours.
4. Contrôle sur chaque nœud : `lsblk -o NAME,TYPE,MOUNTPOINT` montre `crypt` sous `/` et `/var/lib/rancher` ;
   `cryptsetup luksDump` montre le jeton `clevis` et l'algorithme `argon2id`.
5. Preuve exigée : relevé signé du contrôle 4 pour chaque nœud, et essai de redémarrage après coupure.
