#!/usr/bin/env bash
# h55 (D32) — mutations du portail des clients : lien public (passerelle, inventaire, rôles, sondes), inscription ouverte
# (CSRF, realm, plafonds, quotas, isolation, suspension) et tarifs appliqués aux inscrits (FIN-01, FIN-02, FIN-03, ADM-09).
# Chaque mutation injecte UN défaut (une substitution exacte), lance les essais qui le gardent, exige qu'ils ÉCHOUENT, puis
# restaure le fichier d'origine (toujours). Une mutation « survivante » (essais verts) ou inapplicable fait sortir le script en erreur.
# Aucun essai n'est modifié. Usage : bash infra/installation/mutations-portail-clients.sh [filtre]   (≈ 20 à 90 s par mutation)
# Exige Docker (Keycloak local souverain-keycloak-local:26.8.2, image Caddy a5-passerelle:essai) comme les essais eux-mêmes.
# shellcheck disable=SC2016
set -euo pipefail
cd "$(dirname "$0")/../.." || exit 1
export SOUVERAIN_AGENT="${SOUVERAIN_AGENT:-h55}" SOUVERAIN_KEYCLOAK_IMAGE="${SOUVERAIN_KEYCLOAK_IMAGE:-souverain-keycloak-local:26.8.2}"
filtre="${1:-}"
survivantes=0
journal=$(mktemp)

# mutation <id> <fichier> <ancien> <nouveau> [<ancien2> <nouveau2>] -- <essais...>
mutation() {
  local id="$1" f="$2" ancien="$3" nouveau="$4" a2="" n2=""
  shift 4
  if [ "$1" != -- ]; then a2="$1"; n2="$2"; shift 2; fi
  shift
  [[ -n "$filtre" && "$id" != *"$filtre"* ]] && return 0
  cp "$f" "$f.orig"
  # shellcheck disable=SC2064
  trap "mv -f '$f.orig' '$f' 2>/dev/null" RETURN
  if ! python3 -I - "$f" "$ancien" "$nouveau" "$a2" "$n2" <<'PY'; then
import sys
f, a, n, a2, n2 = sys.argv[1:6]
s = open(f, encoding='utf8').read()
for x, y in ((a, n), (a2, n2)):
    if not x:
        continue
    if s.count(x) != 1:
        sys.exit(f"motif trouvé {s.count(x)} fois (attendu 1) : {x[:70]}")
    s = s.replace(x, y)
open(f, 'w', encoding='utf8').write(s)
PY
    echo "ERREUR $id : mutation non applicable"
    survivantes=$((survivantes + 1))
    return 0
  fi
  if npx vitest run "$@" >"$journal" 2>&1; then
    echo "SURVIVANTE $id (les essais restent verts)"
    survivantes=$((survivantes + 1))
  else
    echo "TUÉE       $id ($(grep -cE '^ *(×|FAIL)' "$journal") échec(s))"
  fi
}

SRV=apps/api/src/http/serveur.ts
INS=apps/api/src/domaine/inscription-locataires.ts
PAS=apps/api/src/domaine/passerelles.ts
API=tests/integration/portail-clients.test.ts
CAD=tests/securite/portail-clients-banc.test.ts
INST=tests/infra/portail-clients-installation.test.ts
TAR=tests/integration/portail-clients-tarifs.test.ts
GAR=tests/integration/portail-clients-garde-fous.test.ts

# --- inscription ouverte (API + PostgreSQL + Keycloak réels)
mutation csrf-session-client "$SRV" \
  $'    const lecture = req.method === \'GET\' || req.method === \'HEAD\';\n    if (!lecture && req.headers.origin !== connexion.origine)\n      throw new ErreurMetier(\'CSRF_REFUSED\', 403, \'origine de la requête refusée\');\n    await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.preAuthentification, false);\n    const maintenant = maintenantSur(this.config, \'validation d’une session du portail\');' \
  $'    const lecture = req.method === \'GET\' || req.method === \'HEAD\';\n    await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.preAuthentification, false);\n    const maintenant = maintenantSur(this.config, \'validation d’une session du portail\');' -- "$API"
mutation realm-par-hote "$SRV" \
  "return q['realm'] === 'locataires' || hote === new URL(l.origine).host.toLowerCase() ? 'locataires' : 'plateforme';" \
  "return q['realm'] === 'locataires' ? 'locataires' : 'plateforme';" -- "$API"
mutation plafond-par-adresse "$INS" "if ((heure.rows[0]?.n ?? 0) >= parAdresse)" "if ((heure.rows[0]?.n ?? 0) >= parAdresse + 100000)" -- "$API"
mutation plafond-du-jour "$INS" "if ((jour.rows[0]?.n ?? 0) >= parJour)" "if ((jour.rows[0]?.n ?? 0) >= parJour + 100000)" -- "$API"
mutation quota-applications apps/api/src/domaine/quotas-organisation.ts \
  "if ((n.rows[0]?.n ?? 0) >= maxApplications)" "if ((n.rows[0]?.n ?? 0) >= maxApplications + 100000)" -- "$API"
mutation jetons-gerer-accorde "$INS" "const PORTEES_JETON_SEULEMENT: readonly Portee[] = ['jetons:gerer'];" "const PORTEES_JETON_SEULEMENT: readonly Portee[] = [];" -- "$API"
mutation organisation-suspendue-ignoree "$INS" \
  "if (l.organisation_etat !== 'ACTIVE') throw new ErreurMetier('ORGANIZATION_SUSPENDED', 403, 'organisation suspendue');" "" -- "$API"
mutation compte-suspendu-ignore "$INS" "if (l.etat !== 'ACTIF') throw new ErreurMetier('ACCOUNT_SUSPENDED', 403, 'compte suspendu');" "" -- "$API" "$GAR"
# Deux retours « déjà inscrit » (avant la transaction, puis dans la transaction) : les deux sont retirés ensemble (le premier seul n'est qu'une optimisation).
mutation idempotence-retrouver "$INS" $'  const existant = await retrouver(pool, e.sujet);\n  if (existant !== undefined) return existant;\n' "" \
  $'    const deja = await retrouver(c, e.sujet);\n    if (deja !== undefined) return deja;\n' "" -- "$API" "$GAR"
mutation audit-sans-adresse "$INS" $'      apres: { organisationId, utilisateurId, role: \'proprietaire\', quotas },\n      adresse: e.adresse,' \
  $'      apres: { organisationId, utilisateurId, role: \'proprietaire\', quotas },' -- "$API"
# --- lien public (Caddy réel, simulation des rôles)
mutation passerelle-refus-par-defaut "$PAS" $'          `${i}${i}@hors_portail not path_regexp portail_permis \\`${CHEMINS_PORTAIL_REGEXP}\\``,\n          `${i}${i}respond @hors_portail "Introuvable" 404`,' "" -- "$CAD"
mutation passerelle-racine-console "$PAS" $'          `${i}${i}@portail_racine path /`,\n          `${i}${i}rewrite @portail_racine /portail.html`,' "" -- "$CAD"
mutation passerelle-action-plateforme "$PAS" "(/consumption(/[a-z-]+)?|/actions/renommer)?))\$'" "(/consumption(/[a-z-]+)?|/actions/[a-z-]+)?))\$'" -- "$CAD"
mutation passerelle-chemins-suspects "$PAS" "export const CHEMINS_SUSPECTS_REGEXP = '(^|/)\\\\.\\\\.?(/|\$)|//|\\\\\\\\';" "export const CHEMINS_SUSPECTS_REGEXP = '^\$a';" -- "$CAD"
mutation passerelle-hote-du-panneau "$PAS" "  if (accesAdmin !== undefined && accesAdmin.hote === p.hote)" "  if (false as boolean)" -- "$CAD"
mutation passerelle-route-absente "$PAS" "if (o.portailClients !== undefined && !vus.has(o.portailClients.hote))" "if (false as boolean)" -- "$CAD"
mutation inventaire-domaine infra/installation/lib/inventaire.py 'if not hote.endswith("." + inv["domaine"]):
        erreurs.append(f"portail_clients.hote' 'if False:
        erreurs.append(f"portail_clients.hote' -- "$INST"
mutation identite-realm-sans-option infra/installation/roles/identite.sh \
  'if [ -n "${INV_PORTAIL_CLIENTS_HOTE:-}" ]; then journal SIMULER "installerait aussi' 'if true; then journal SIMULER "installerait aussi' -- "$INST"
mutation sonde-console-ouverte infra/installation/verifier-installation.sh '        404) ok "portail-ferme$chemin"' '        200|404) ok "portail-ferme$chemin"' -- "$INST"
mutation variable-posee-a-la-main infra/installation/roles/plateforme.sh \
  '        PASSERELLE_PORTAIL_CLIENTS_* | SOUVERAIN_PORTAIL_ORIGINE | SOUVERAIN_OIDC_EMETTEUR_LOCATAIRES)' '        PASSERELLE_PORTAIL_CLIENTS_XX)' -- "$INST"
# --- tarifs appliqués aux inscrits (PostgreSQL réel)
FAC=apps/api/src/domaine/facturation.ts
mutation tarif-ignore "$FAC" "      const prix = plan.prix[ressource];" "      const prix = 0;" -- "$TAR"
mutation tarif-zero-facture "$FAC" "montantHt: Number(montantLigne(ressource, BigInt(mesure), BigInt(prix), params.decimales))," "montantHt: Math.max(1, Number(montantLigne(ressource, BigInt(mesure), BigInt(prix), params.decimales)))," -- "$TAR"
mutation plan-autre-classe "$FAC" "const plan = await planEnVigueur(c, classe, debut);" "const plan = await planEnVigueur(c, 'or', debut);" -- "$TAR"
mutation inscrit-hors-mesure apps/api/src/domaine/consommation.ts \
  "'SELECT organisation_id, nom, identifiant_technique FROM applications WHERE etat = ANY(\$1::text[]) ORDER BY id'" \
  "\"SELECT organisation_id, nom, identifiant_technique FROM applications a WHERE etat = ANY(\$1::text[]) AND NOT EXISTS (SELECT 1 FROM journal_audit j WHERE j.action = 'organisation.inscription' AND j.ressource = 'organisation/' || a.organisation_id::text) ORDER BY id\"" -- "$TAR"
# Deux garde-fous indépendants (SQL des candidates, puis solde dans la transaction) : les deux sont retirés ensemble.
mutation relance-facture-zero apps/api/src/domaine/facturation-paiements.ts "if (f === null || f.solde <= 0) return [];" "if (f === null) return [];" \
  $'<= $1\n        AND f.total_ttc > coalesce((SELECT sum(a.total_ttc)' $'<= $1\n        AND f.total_ttc >= coalesce((SELECT sum(a.total_ttc)' -- "$TAR"
mutation suspension-impaye-ignoree apps/api/src/domaine/facturation-paiements.ts "if (o.rows[0]?.etat !== 'ACTIVE') return 'suspension_deja_en_cours';" "return 'suspension_deja_en_cours';" -- "$TAR"
mutation tarif-public-gratuit-faux apps/api/src/domaine/tarifs-publics.ts "gratuit: lignes.every((l) => l.prix === '0')," "gratuit: false," -- "$TAR"
mutation tarif-par-defaut-invente apps/api/src/domaine/tarifs-publics.ts "classes.push({ classe, enVigueur: false });" "classes.push({ classe, enVigueur: true, libelle: 'defaut', effetLe: instant.toISOString(), gratuit: true, lignes: [] });" -- "$TAR"

rm -f "$journal"
if [ "$survivantes" -ne 0 ]; then
  echo "$survivantes mutation(s) survivante(s) ou inapplicable(s)"
  exit 1
fi
echo "toutes les mutations sont tuées"
