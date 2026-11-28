---------------------------- MODULE M2_inscription ----------------------------
(* M2 — Inscription d'un nœud (§7.2, CLU-04, CLU-08, E-20).                      *)
(* Sûreté : jeton consommé une fois ; aucun secret ni charge avant approbation. *)
(* Vivacité : un nœud approuvé devient actif ou est mis en quarantaine.          *)
EXTENDS Naturals, FiniteSets
CONSTANTS Noeuds, Jetons, Sabotage
VARIABLES etat, emis, consommes, porteur, approuve, secrets
vars == <<etat, emis, consommes, porteur, approuve, secrets>>
Engage == {"INSCRIT", "APPROUVE", "ADMISSION", "ACTIF"}
Init == /\ etat = [n \in Noeuds |-> "EN_ATTENTE"] /\ emis = {} /\ consommes = {}
        /\ porteur = [j \in Jetons |-> "aucun"] /\ approuve = {} /\ secrets = {}
Emettre(j) == /\ j \notin emis /\ emis' = emis \cup {j} /\ UNCHANGED <<etat, consommes, porteur, approuve, secrets>>
Inscrire(n, j) == /\ etat[n] = "EN_ATTENTE" /\ j \in emis /\ (j \notin consommes \/ Sabotage)
                  /\ consommes' = consommes \cup {j}
                  /\ porteur' = [porteur EXCEPT ![j] = IF porteur[j] = "aucun" THEN n ELSE "plusieurs"]
                  /\ etat' = [etat EXCEPT ![n] = "INSCRIT"] /\ UNCHANGED <<emis, approuve, secrets>>
Approuver(n) == /\ etat[n] = "INSCRIT" /\ etat' = [etat EXCEPT ![n] = "APPROUVE"] /\ approuve' = approuve \cup {n}
                /\ UNCHANGED <<emis, consommes, porteur, secrets>>
Admettre(n) == /\ etat[n] = "APPROUVE" /\ etat' = [etat EXCEPT ![n] = "ADMISSION"]
               /\ UNCHANGED <<emis, consommes, porteur, approuve, secrets>>
Reussir(n) == /\ etat[n] = "ADMISSION" /\ etat' = [etat EXCEPT ![n] = "ACTIF"] /\ secrets' = secrets \cup {n}
              /\ UNCHANGED <<emis, consommes, porteur, approuve>>
Echouer(n) == /\ etat[n] = "ADMISSION" /\ etat' = [etat EXCEPT ![n] = "QUARANTAINE"]
              /\ UNCHANGED <<emis, consommes, porteur, approuve, secrets>>
Quarantaine(n) == /\ etat[n] # "QUARANTAINE" /\ etat' = [etat EXCEPT ![n] = "QUARANTAINE"]
                  /\ secrets' = secrets \ {n} /\ approuve' = approuve \ {n} /\ UNCHANGED <<emis, consommes, porteur>>
\* E-20 : la réinstallation repart de EN_ATTENTE (nouveau jeton, nouvelle approbation).
Reinstaller(n) == /\ etat[n] = "QUARANTAINE"
                  /\ etat' = [etat EXCEPT ![n] = "EN_ATTENTE"] /\ UNCHANGED <<emis, consommes, porteur, approuve, secrets>>
Next == \/ \E j \in Jetons : Emettre(j)
        \/ \E n \in Noeuds : \/ \E j \in Jetons : Inscrire(n, j)
                             \/ Approuver(n) \/ Admettre(n) \/ Reussir(n) \/ Echouer(n) \/ Quarantaine(n) \/ Reinstaller(n)
Spec == Init /\ [][Next]_vars /\ \A n \in Noeuds : WF_vars(Admettre(n)) /\ WF_vars(Reussir(n) \/ Echouer(n))
JetonUsageUnique == \A j \in Jetons : porteur[j] # "plusieurs"
SecretsApresApprobation == \A n \in secrets : etat[n] = "ACTIF" /\ n \in approuve
EngageAvecJeton == \A n \in Noeuds : etat[n] \in Engage => \E j \in consommes : porteur[j] = n
ApprouveDevientActifOuQuarantaine == \A n \in Noeuds : (etat[n] = "APPROUVE") ~> (etat[n] \in {"ACTIF", "QUARANTAINE"})
=============================================================================
