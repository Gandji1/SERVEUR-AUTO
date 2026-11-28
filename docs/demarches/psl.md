# Demande d'inscription à la Public Suffix List (E-01) — à déposer par le MOA

Dépôt : demande de fusion sur le dépôt public de la Public Suffix List (section privée), par le titulaire
du domaine de contenus. Délai externe : plusieurs semaines (RSK-24). La sécurité N0 ne dépend pas de ce
délai : la réécriture `__Host-` du relais l'assure seule (prototype T0-07).

Entrées demandées (section privée) :

```text
// SouverainNet : https://<domaine-contenus>
// Submitted by <nom du MOA> <adresse>
c.<domaine-contenus>
c.<domaine-contenus-alignees>
```

Pièces exigées par les mainteneurs : enregistrement TXT `_psl.c.<domaine-contenus>` pointant vers la
demande ; durée d'enregistrement du domaine supérieure à deux ans (D2 : 5 ans) ; justification
(isolement des témoins entre sites de locataires).
