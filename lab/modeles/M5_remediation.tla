---------------------------- MODULE M5_remediation ----------------------------
(* M5 — Remédiation (AUT-08, AUT-09, ENG-14 ; E-05).                            *)
(* Sûreté : au plus 3 tentatives par ressource ; aucune suppression ; au plus un *)
(* acteur par ressource ; une panne d'un seul domaine ne gèle pas la réparation. *)
(* Vivacité : une panne simple est réparée ou escaladée.                         *)
EXTENDS Naturals, FiniteSets
CONSTANTS Ressources, Domaines, Acteurs, Sabotage
VARIABLES panne, tentatives, verrou, supprimees, escaladees, gel, deuxDomainesVus
vars == <<panne, tentatives, verrou, supprimees, escaladees, gel, deuxDomainesVus>>
\* Deux ressources dans deux domaines de panne distincts (le nœud en P1).
DomaineDe == [r \in Ressources |-> IF r = "r1" THEN "d1" ELSE "d2"]
Init == panne = {} /\ tentatives = [r \in Ressources |-> 0] /\ verrou = [r \in Ressources |-> "aucun"]
        /\ supprimees = {} /\ escaladees = {} /\ gel = FALSE /\ deuxDomainesVus = FALSE
DomainesTouches == {DomaineDe[r] : r \in panne}
\* E-05 : le disjoncteur se déclenche à partir de deux domaines (saboté : dès qu'une ressource tombe).
Disjoncteur == IF Sabotage THEN panne # {} ELSE Cardinality(DomainesTouches) >= 2
Tomber(r) == /\ r \notin panne /\ panne' = panne \cup {r} /\ gel' = (gel \/ Cardinality({DomaineDe[x] : x \in panne \cup {r}}) >= 2 \/ Sabotage)
             /\ deuxDomainesVus' = (deuxDomainesVus \/ Cardinality({DomaineDe[x] : x \in panne \cup {r}}) >= 2)
             /\ UNCHANGED <<tentatives, verrou, supprimees, escaladees>>
Prendre(a, r) == /\ r \in panne /\ verrou[r] = "aucun" /\ ~gel /\ r \notin escaladees
                 /\ verrou' = [verrou EXCEPT ![r] = a] /\ UNCHANGED <<panne, tentatives, supprimees, escaladees, gel, deuxDomainesVus>>
\* Action de la liste fermée (redémarrer, replacer) : réussit ou échoue ; jamais de suppression.
Reparer(a, r) == /\ verrou[r] = a /\ tentatives[r] < 3
                 /\ tentatives' = [tentatives EXCEPT ![r] = @ + 1]
                 /\ \/ panne' = panne \ {r}
                    \/ panne' = panne
                 /\ verrou' = [verrou EXCEPT ![r] = "aucun"] /\ UNCHANGED <<supprimees, escaladees, gel, deuxDomainesVus>>
Escalader(r) == /\ r \in panne /\ tentatives[r] = 3 /\ r \notin escaladees /\ escaladees' = escaladees \cup {r}
                /\ UNCHANGED <<panne, tentatives, verrou, supprimees, gel, deuxDomainesVus>>
Next == \E r \in Ressources : Tomber(r) \/ Escalader(r) \/ \E a \in Acteurs : Prendre(a, r) \/ Reparer(a, r)
Spec == Init /\ [][Next]_vars /\ \A r \in Ressources : WF_vars(Escalader(r)) /\ \A a \in Acteurs : WF_vars(Reparer(a, r)) /\ WF_vars(\E b \in Acteurs : Prendre(b, r))
TentativesBornees == \A r \in Ressources : tentatives[r] <= 3
AucuneSuppression == supprimees = {}
UnActeurParRessource == \A r \in Ressources : verrou[r] \in Acteurs \cup {"aucun"}
\* Le gel est manuel à lever (E-05) : il n'existe jamais sans deux domaines tombés ensemble.
PanneSimpleNeGelePas == gel => deuxDomainesVus
PanneSimpleTraitee == \A r \in Ressources : (r \in panne /\ Cardinality(DomainesTouches) = 1) ~> (r \notin panne \/ r \in escaladees \/ gel)
=============================================================================
