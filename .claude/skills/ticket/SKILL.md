---
name: ticket
description: Exécute un ticket du plan SouverainNet de bout en bout.
disable-model-invocation: true
argument-hint: "[identifiant du ticket]"
---
Ticket : $ARGUMENTS
1. Lis sa ligne dans plan/tickets.csv, ses exigences dans docs/tdr/, la section du plan du lot.
   Vérifie que les tickets dont il dépend sont terminés. Sinon, arrête et dis-le.
2. Passe en mode plan : fichiers touchés, contrats, cas d'échec, test prévu par exigence, risques.
   Toute ambiguïté ou contradiction : pose la question (ENG-11). Attends l'approbation.
3. Écris les tests d'abord, montre qu'ils échouent pour la bonne raison, puis le code.
   Chaque test cite l'identifiant qu'il vérifie.
4. Lance `make verifier` et montre la sortie.
5. Appelle le sous-agent verificateur ; ajoute relecteur-securite si le ticket est de criticité haute.
6. Corrige, puis mets à jour plan/statut.csv uniquement pour les exigences prouvées.
7. Rends le dossier de preuve : commandes, sorties, limites restantes, dette créée.
