---------------------------- MODULE M4_hors_ligne ----------------------------
(* M4 — File hors ligne et îlot (CLI-24, CLI-32, INV-04 ; E-16, E-23).          *)
(* Le client écrit hors ligne ; l'îlot relaie sans jamais acquitter ; seule la   *)
(* région source acquitte. L'îlot peut disparaître avec sa file.                 *)
(* Sûreté : aucune écriture confirmée n'est absente de la source ; le client ne  *)
(* jette une action qu'après accusé de la source.                                *)
(* Vivacité : reconnecté, toute écriture est appliquée ou signalée.              *)
EXTENDS Naturals, FiniteSets
CONSTANTS Actions, Sabotage
VARIABLES client, ilot, source, confirmees, signalees, connecte
vars == <<client, ilot, source, confirmees, signalees, connecte>>
Init == client = {} /\ ilot = {} /\ source = {} /\ confirmees = {} /\ signalees = {} /\ connecte = FALSE
Ecrire(a) == /\ a \notin client \cup source \cup signalees /\ client' = client \cup {a}
             /\ UNCHANGED <<ilot, source, confirmees, signalees, connecte>>
VersIlot(a) == /\ a \in client /\ ilot' = ilot \cup {a}
               \* Saboté : l'îlot « confirme » et le client oublie l'action.
               /\ client' = IF Sabotage THEN client \ {a} ELSE client
               /\ confirmees' = IF Sabotage THEN confirmees \cup {a} ELSE confirmees
               /\ UNCHANGED <<source, signalees, connecte>>
PerteIlot == /\ ilot # {} /\ ilot' = {} /\ UNCHANGED <<client, source, confirmees, signalees, connecte>>
Reconnecter == /\ ~connecte /\ connecte' = TRUE /\ UNCHANGED <<client, ilot, source, confirmees, signalees>>
\* La source applique (idempotent) puis acquitte ; ou refuse (conflit tranché à la source) et l'action est signalée.
Appliquer(a) == /\ connecte /\ a \in client \cup ilot /\ source' = source \cup {a} /\ confirmees' = confirmees \cup {a}
                /\ client' = client \ {a} /\ ilot' = ilot \ {a} /\ UNCHANGED <<signalees, connecte>>
Refuser(a) == /\ connecte /\ a \in client /\ signalees' = signalees \cup {a} /\ client' = client \ {a}
              /\ ilot' = ilot \ {a} /\ UNCHANGED <<source, confirmees, connecte>>
Next == \/ \E a \in Actions : Ecrire(a) \/ VersIlot(a) \/ Appliquer(a) \/ Refuser(a)
        \/ PerteIlot \/ Reconnecter
Spec == Init /\ [][Next]_vars /\ WF_vars(Reconnecter) /\ \A a \in Actions : WF_vars(Appliquer(a))
ConfirmeeEstALaSource == confirmees \subseteq source
AucunePerteSilencieuse == \A a \in Actions : (a \in client \cup ilot \cup source \cup signalees) \/ a \notin (confirmees)
EnAttenteFinitTraitee == \A a \in Actions : (a \in client) ~> (a \in source \cup signalees)
=============================================================================
