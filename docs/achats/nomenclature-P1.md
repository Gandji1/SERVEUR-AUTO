# Nomenclature d'achat — profil P1 (INF-16, annexe H corrigée par E-34)

Quantités par **site**. Aucun prix : devis locaux à obtenir par le MOA (TDR §23.3). Le bilan d'énergie se
calcule sur les **relevés mesurés** avec `infra/energie/bilan.py` (E-08), jamais sur ce tableau.

## Site de la région mère

| Ensemble | Qté | Exigences | Spécification minimale |
|---|---|---|---|
| Nœuds polyvalents | 3 | §5.3, INF-02 | 24-32 cœurs, 128 Go ECC, NVMe à protection d'alimentation, TPM 2.0 + démarrage sécurisé (E-04), 2 × 10 GbE, gestion à distance isolée |
| Machines de socle | 2 | AUT-01, E-34 | 4-8 cœurs, 16-32 Go ECC, **2 × 1,92 To** SSD, TPM 2.0, alimentations distinctes |
| Routeurs-pare-feu OPNsense | 2 | INF-11, ADR-36 | Paire CARP, 4 ports ≥ 10 GbE |
| Commutateurs | 2 | INF-11, D20 | Deux par plan physique, réseaux logiques en VLAN, agrégation de liens |
| Climatisation | 2 | INF-18 (N+1) | Inverseur, alerte et arrêt gracieux (INF-13) |
| Capteurs (température, humidité, eau, fumée, porte) | 1 jeu | INF-18 | Reliés à la supervision |
| Contrôle d'accès physique et registre | 1 | INF-07 | Baie du socle fermée à clé, détection d'ouverture (E-04) |
| Extinction automatique | 1 | INF-13 | Adaptée à l'électronique |
| Parafoudre et mise à la terre | 1 par arrivée | INF-13 | |
| Énergie solaire, régulateurs, onduleurs-chargeurs, batteries | selon bilan | §5.5, E-08 | Dimensionné par `bilan.py` sur mesures, SoH fin de vie 0,8 |
| Groupe électrogène | option | INF-14, D13 | Obligatoire dès P2 |
| Modems GSM et cartes SIM | 2 | SVC-10 | Deux opérateurs |
| Récepteur GNSS + oscillateur de référence | 1 | INF-08, E-29 | Dérive ≤ 1 s par 72 h sans GNSS |
| Console de secours (écran, clavier) | 1 | AUT-03 | |
| Clés de sécurité FIDO2 | ≥ 6 | E-31, CNT-02 | |
| Pièces de rechange | 1 jeu | INF-04 (DOIT en P1, E-27) | Disque, alimentation, mémoire, carte réseau, optiques |
| Wattmètre | 1 | E-08 | Relevés signés |
| Outillage | 1 lot | — | |

## Site de sauvegarde (E-25)

| Ensemble | Qté | Spécification |
|---|---|---|
| Machine de sauvegarde | 1 | ZFS, ≈ 85 To bruts pour 10 To de données (hypothèse E-25), 64 Go ECC, 10 GbE |
| Machine de socle réduite | 1 | Temps, Tang, console |
| Contrôle d'accès | 1 | INF-07 |
| Onduleur | 1 | Bilan séparé (E-08) |

## Hors site et laboratoire

| Ensemble | Qté | Remarque |
|---|---|---|
| Supports et coffres de la racine hors ligne | 2 supports, **2 coffres** | Deux lieux (CNT-02, BAK-10) |
| Machine observatrice | 1 | Hors région (OBS-03) |
| Pré-production | 3 + 2 + 1 machines ou VM | Reproduit les rôles de P1 (E-35) |
| Hôte de laboratoire P0 | 1 | ≥ 64 Go RAM |
| Banc d'essais longs | 3 machines | E-10 |
| Machines vierges pour la reconstruction | 3 | TST-33 |

Validé par :
