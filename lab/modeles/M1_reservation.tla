---------------------------- MODULE M1_reservation ----------------------------
(***************************************************************************)
(* M1 — Réservation de nom (plan §6.1 ; DNS-03, DNS-06, INV-07 ; E-21).    *)
(* Des clients concurrents réservent un même (étiquette, extension) ; une  *)
(* réponse peut être perdue après validation (le client rejoue avec la     *)
(* même clé d'idempotence, qui renvoie la réponse conservée — E-22).       *)
(* Sûreté  : jamais deux succès pour une même génération de réservation ;  *)
(*           un rejeu ne crée aucun second effet.                           *)
(* Vivacité : toute réservation finit attribuée ou expirée.                 *)
(* Jumeau exécutable sur bornes finies : tests/modeles/m1.test.ts.          *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Clients, MaxRejeux, MaxGenerations, Sabotage

VARIABLES
  detenteur,   \* client détenteur, ou "aucun"
  etat,        \* "DISPONIBLE" | "RESERVE" | "ACTIF"
  gen,         \* génération de la réservation courante (incrémentée à chaque réservation)
  conserve,    \* client -> réponse conservée par la table d'idempotence : <<"rien",0>> | <<résultat, génération>>
  recu,        \* client -> dernière réponse reçue
  rejeux

vars == <<detenteur, etat, gen, conserve, recu, rejeux>>
Aucun == "aucun"
Rien == <<"rien", 0>>

Init ==
  /\ detenteur = Aucun /\ etat = "DISPONIBLE" /\ gen = 0
  /\ conserve = [c \in Clients |-> Rien]
  /\ recu = [c \in Clients |-> Rien]
  /\ rejeux = 0

Reserver(c) ==
  /\ recu[c] = Rien
  /\ IF conserve[c] # Rien
       THEN /\ recu' = [recu EXCEPT ![c] = conserve[c]]          \* rejeu : même réponse, aucun effet
            /\ UNCHANGED <<detenteur, etat, gen, conserve, rejeux>>
       \* Saboté : la contrainte d'unicité est retirée, une réservation en cours peut être reprise.
       ELSE IF (etat = "DISPONIBLE" /\ gen < MaxGenerations) \/ (Sabotage /\ etat = "RESERVE")
              THEN LET g == IF etat = "DISPONIBLE" THEN gen + 1 ELSE gen
                       r == <<"succes", g>> IN
                   /\ detenteur' = c /\ etat' = "RESERVE" /\ gen' = g
                   /\ conserve' = [conserve EXCEPT ![c] = r]
                   /\ recu' = [recu EXCEPT ![c] = r]
                   /\ UNCHANGED rejeux
              ELSE LET r == <<"conflit", gen>> IN
                   /\ conserve' = [conserve EXCEPT ![c] = r]
                   /\ recu' = [recu EXCEPT ![c] = r]
                   /\ UNCHANGED <<detenteur, etat, gen, rejeux>>

PerteDeReponse(c) ==
  /\ recu[c] # Rien /\ rejeux < MaxRejeux
  /\ recu' = [recu EXCEPT ![c] = Rien] /\ rejeux' = rejeux + 1
  /\ UNCHANGED <<detenteur, etat, gen, conserve>>

Attribuer == /\ etat = "RESERVE" /\ etat' = "ACTIF"
             /\ UNCHANGED <<detenteur, gen, conserve, recu, rejeux>>

Expirer == /\ etat = "RESERVE" /\ etat' = "DISPONIBLE" /\ detenteur' = Aucun
           /\ UNCHANGED <<gen, conserve, recu, rejeux>>

Next == \/ \E c \in Clients : Reserver(c) \/ PerteDeReponse(c)
        \/ Attribuer \/ Expirer

Spec == Init /\ [][Next]_vars /\ WF_vars(Attribuer \/ Expirer)

UnSeulDetenteur == (etat # "DISPONIBLE") <=> (detenteur # Aucun)
SuccesUniqueParGeneration ==
  \A a, b \in Clients : (conserve[a][1] = "succes" /\ conserve[b][1] = "succes" /\ conserve[a][2] = conserve[b][2]) => a = b
DetenteurAReussi == (etat # "DISPONIBLE") => (conserve[detenteur] = <<"succes", gen>>)
RejeuSansEffet == \A c \in Clients : recu[c] # Rien => recu[c] = conserve[c]
ReservationTerminee == (etat = "RESERVE") ~> (etat \in {"ACTIF", "DISPONIBLE"})
=============================================================================
