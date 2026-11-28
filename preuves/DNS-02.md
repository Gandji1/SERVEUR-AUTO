# DNS-02 — Contrôle des extensions auprès de l'IANA et de l'ICANN

Méthode : A (analyse). Ticket : T0-06. Date du relevé : 2026-11-28 15:55 UTC.

## Sources archivées (`docs/verifications/DNS-02/2026-11-28/`)

| Source | Version | Contenu archivé |
|---|---|---|
| IANA, extensions déléguées | `# Version 2026112800, Last Updated Sat Nov 28 07:07:01 2026 UTC`, 1 435 extensions | `iana_tlds.txt.gz` |
| ICANN, candidatures du cycle 2026 (API APS) | 2 783 candidatures récupérées sur 2 783 annoncées, identifiants uniques contrôlés | `icann_candidatures.json.gz` |
| Rapport | empreintes SHA-256 des deux sources | `rapport.json` |

Commande rejouable, en ligne puis hors ligne :

```bash
python3 -I infra/dns/verif-icann/verifier_extensions.py --extensions bni,afriq,zeta,souverain,come,nete,orga,infoo,bizz,eduu --archive docs/verifications/DNS-02/<date>
python3 -I infra/dns/verif-icann/verifier_extensions.py --extensions bni,afriq,zeta,souverain,nete,orga --hors-ligne docs/verifications/DNS-02/2026-11-28
```

## Résultats

| Extension | Déléguée | Candidature 2026 active | Voisines à une lettre (déléguées ou candidates) | Verdict |
|---|---|---|---|---|
| `.bni` | non | non | `bi`, `bn` (déléguées) ; `bnb`, `uni`, `bci` (candidates) | libre |
| `.afriq` | non | non | aucune | libre |
| `.zeta` | non | non | `beta`, `meta` (candidatures actives) | libre |
| `.souverain` | non | non | aucune | libre |
| `.come` | non | **oui : HKZI2636T-T87691, Hong Kong Zhongze International Limited, « String Evaluation Processing »** | `com`, `core` | **collision : exclue** |
| `.nete` | non | non | `net`, `note` | libre |
| `.orga` | non | non | `org` | libre |
| `.infoo`, `.bizz`, `.eduu` | non | non | `info` ; `biz`, `buzz` ; `edu` | libres (variantes facultatives) |

Le fichier ICANN des ensembles en concurrence (17/11/2026) ne contient aucune des chaînes ci-dessus : il
ne liste que les chaînes à plusieurs candidats, d'où le recours à la liste complète des candidatures.

## Conséquences (erratum E-12, décision D1 et D12)

1. `.come` est retirée de la liste signée des extensions (DNS-01) ; aucune remplaçante n'est proposée,
   pour ne pas accroître le risque d'hameçonnage (RSK-16).
2. Les voisines à une lettre ne sont pas des collisions de résolution, mais `.zeta` (`meta`, `beta`) et
   `.bni` (`bi`, `bn`) entrent dans la surveillance des homographes (DNS-18 d).
3. La délégation future d'une de nos extensions dans la racine publique ferait masquer par nos clients des
   noms publics réels, ce qui violerait INV-02 : le contrôle est rejoué automatiquement chaque semaine et
   à chaque version du client (erratum E-13).

Résultat : 9 extensions libres ; `.come` en collision avec une candidature ICANN 2026 active, à exclure.
Validé par :
