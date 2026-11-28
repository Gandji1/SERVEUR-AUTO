# Registre des risques (TDR §25.1, réécrit par E-35)

Échelle : probabilité P et impact I de 1 (faible) à 4 (critique) ; criticité = P × I. Propriétaire : MOA
sauf mention. Revue mensuelle.

| ID | Risque | P | I | Traitement | Exigences, errata |
|---|---|---|---|---|---|
| RSK-01 | Collision d'une extension avec la racine publique | 2 | 4 | Contrôle ICANN hebdomadaire, retrait automatique de la configuration client | DNS-02, E-12, E-13 |
| RSK-16 | Hameçonnage par extensions alignées | 3 | 3 | `.come` exclue ; garde-fous de grammaire et de noms notoires ; signalement qualifié | DNS-18, E-07, E-21 |
| RSK-24 | Inscription PSL refusée ou tardive | 2 | 3 | Réécriture `__Host-` au relais (indépendante de la PSL, prouvée en navigateur) | E-01, T0-07 |
| RSK-25 | Isolement d'origines N0 défaillant | 1 | 4 | Une origine par site, prototype concluant, tests hostiles en navigateurs réels à chaque version | E-01, CLI-18 |
| RSK-26 | Racine privée usurpant un tiers (IP, courriel) | 1 | 4 | Contraintes de noms complètes sur racine et intermédiaires, prouvées OpenSSL et Go | E-18, PKI-01 |
| RSK-27 | Délais d'achat et d'installation du matériel | 3 | 3 | Jalon « matériel installé » entre L0 et L1 ; essais sur banc virtuel en attendant | E-10 |
| RSK-28 | Essais longs (30 jours, 72 h) échoués tard | 3 | 3 | Banc réservé, dates au plus tard, porte conditionnelle pour l'îlot | E-10, D26 |
| RSK-29 | Dépendance au relais Web Push | — | — | **Éliminé** : Web Push retiré (ADR-53) | E-19 |
| RSK-30 | Construction nocturne de TLC non publiée | 2 | 2 | Figée par empreinte ; remplacement par version publiée au miroir interne | ADR-54 |
| RSK-06 | Dépendance à une seule personne | 3 | 4 | Deux super-administrateurs minimum, parts de Shamir 3 sur 5 | CNT-01, CNT-02, E-32 |
| RSK-31 | Sous-dimensionnement énergétique | 3 | 4 | Bilan mesuré, SoH fin de vie, recharge, mois défavorable, essai de décharge réel | E-08 |
| RSK-32 | Capacité de sauvegarde sous-estimée | 3 | 3 | Formule par nature de donnée, hypothèse 85 To | E-25 |
| RSK-33 | Défaillance du disjoncteur de remédiation | 2 | 3 | Modèle M5 vérifié par TLC, réarmement manuel | E-05 |
| RSK-23 | Modération impossible sur contenus chiffrés | 2 | 3 | Signalement avec clés du plaignant, conservation conservatoire | E-11 |
