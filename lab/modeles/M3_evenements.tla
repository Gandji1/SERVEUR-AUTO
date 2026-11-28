---------------------------- MODULE M3_evenements ----------------------------
(* M3 — Événements et réconciliation (ADM-13, INV-05, INV-07, plan §6.1).        *)
(* L'état désiré et son événement sont écrits dans la même transaction (outbox). *)
(* Le publieur peut tomber après publication et avant marquage : il republie.    *)
(* Sûreté : rejouer ne duplique aucun effet ; aucun événement validé n'est perdu.*)
(* Vivacité : l'état réel converge vers l'état désiré.                           *)
EXTENDS Naturals, FiniteSets
CONSTANTS Changements, Sabotage
VARIABLES desire, outbox, publie, file, effets, reel
vars == <<desire, outbox, publie, file, effets, reel>>
Init == desire = 0 /\ outbox = {} /\ publie = {} /\ file = {} /\ effets = [e \in Changements |-> 0] /\ reel = 0
\* Transaction atomique : donnée et événement (ADM-13). Saboté : l'événement est écrit hors transaction et peut manquer.
Ecrire(e) == /\ e = desire + 1 /\ e \in Changements /\ desire' = e
             /\ outbox' = IF Sabotage /\ e = 1 THEN outbox ELSE outbox \cup {e}
             /\ UNCHANGED <<publie, file, effets, reel>>
Publier(e) == /\ e \in outbox \ publie /\ file' = file \cup {e} /\ UNCHANGED <<desire, outbox, publie, effets, reel>>
Marquer(e) == /\ e \in file /\ e \notin publie /\ publie' = publie \cup {e} /\ UNCHANGED <<desire, outbox, file, effets, reel>>
\* Livraison au moins une fois ; le réconciliateur applique de façon idempotente (clé = numéro d'événement).
Appliquer(e) == /\ e \in file
                /\ effets' = [effets EXCEPT ![e] = IF effets[e] = 0 THEN 1 ELSE effets[e]]
                /\ reel' = IF e > reel THEN e ELSE reel
                /\ UNCHANGED <<desire, outbox, publie, file>>
Next == \E e \in Changements : Ecrire(e) \/ Publier(e) \/ Marquer(e) \/ Appliquer(e)
Spec == Init /\ [][Next]_vars /\ \A e \in Changements : WF_vars(Publier(e)) /\ WF_vars(Appliquer(e))
AucunEffetDouble == \A e \in Changements : effets[e] <= 1
AucunEvenementPerdu == \A e \in 1..desire : e \in outbox
Convergence == <>[](reel = desire)
=============================================================================
