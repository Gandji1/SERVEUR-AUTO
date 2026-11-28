---------------------------- MODULE M6_facturation ----------------------------
(* M6 — Numérotation des factures (FIN-02, plan §6.1 ; E-35 : série par région). *)
(* Plusieurs émetteurs concurrents ; une panne peut survenir entre l'attribution *)
(* d'un numéro et la validation. Sûreté : numéros uniques et sans trou.          *)
(* Vivacité : tout relevé clos produit une facture.                              *)
EXTENDS Naturals, FiniteSets
CONSTANTS Releves, Sabotage
VARIABLES compteur, factures, enCours, clos
vars == <<compteur, factures, enCours, clos>>
Init == compteur = 0 /\ factures = {} /\ enCours = [r \in Releves |-> 0] /\ clos = {}
Clore(r) == /\ r \notin clos /\ clos' = clos \cup {r} /\ UNCHANGED <<compteur, factures, enCours>>
\* Correct : compteur et facture validés dans la même transaction (verrou de ligne sur la série).
Emettre(r) == /\ r \in clos /\ ~(\E f \in factures : f[2] = r) /\ ~Sabotage
              /\ compteur' = compteur + 1 /\ factures' = factures \cup {<<compteur + 1, r>>}
              /\ UNCHANGED <<enCours, clos>>
\* Saboté : numéro tiré d'une séquence hors transaction, perdu si la transaction échoue.
Tirer(r) == /\ Sabotage /\ r \in clos /\ enCours[r] = 0 /\ ~(\E f \in factures : f[2] = r)
            /\ compteur' = compteur + 1 /\ enCours' = [enCours EXCEPT ![r] = compteur + 1] /\ UNCHANGED <<factures, clos>>
Valider(r) == /\ enCours[r] > 0 /\ factures' = factures \cup {<<enCours[r], r>>}
              /\ enCours' = [enCours EXCEPT ![r] = 0] /\ UNCHANGED <<compteur, clos>>
Panne(r) == /\ enCours[r] > 0 /\ enCours' = [enCours EXCEPT ![r] = 0] /\ UNCHANGED <<compteur, factures, clos>>
Next == \E r \in Releves : Clore(r) \/ Emettre(r) \/ Tirer(r) \/ Valider(r) \/ Panne(r)
Spec == Init /\ [][Next]_vars /\ \A r \in Releves : WF_vars(Emettre(r))
Numeros == {f[1] : f \in factures}
SansTrouNiDoublon == Numeros = 1..Cardinality(factures) /\ Cardinality(Numeros) = Cardinality(factures)
ReleveClosFacture == \A r \in Releves : (r \in clos) ~> (\E f \in factures : f[2] = r)
=============================================================================
