#!/usr/bin/env bash
# T3-08 — AUT-04, AUT-05 (E-04) : contrôles du déverrouillage d'UN nœud réel. NON EXÉCUTÉ : ce script est une disposition prête pour
# le matériel du MOA (TPM 2.0, démarrage sécurisé, deux Tang), jamais lancé sur le banc de simulation (ENG-07, INV-01). Il ne fait que
# LIRE l'état du nœud (lecture seule) ; les essais destructifs (arrêt d'un Tang, autre support, repli de Shamir) sont des gestes
# humains décrits dans docs/exploitation/demarrage-froid.md et consignés dans la preuve signée.
# Usage (en administrateur, sur le nœud) : essai-deverrouillage-materiel.sh <périphérique LUKS> <url-tang-a> <url-tang-b>
set -euo pipefail
dev="${1:?périphérique LUKS}"; tang_a="${2:?url Tang A}"; tang_b="${3:?url Tang B}"
ko() { echo "ECART : $*" >&2; ecarts=$((ecarts + 1)); }
ecarts=0
command -v clevis >/dev/null || { echo "clevis absent : nœud non préparé" >&2; exit 2; }
command -v cryptsetup >/dev/null || { echo "cryptsetup absent" >&2; exit 2; }

# 1. TPM 2.0 présent et démarrage sécurisé actif (E-04 pt 2)
[[ -e /dev/tpmrm0 ]] || ko "pas de TPM 2.0 (/dev/tpmrm0) : le nœud serait refusé à l'inscription (E-20)"
mokutil --sb-state 2>/dev/null | grep -q "SecureBoot enabled" || ko "démarrage sécurisé inactif"

# 2. Liaison LUKS2 : politique imbriquée tpm2 (sha256, PCR 7) ET sss t=1 sur les deux Tang (E-04 pt 1)
cryptsetup isLuks --type luks2 "$dev" || ko "$dev n'est pas LUKS2"
liaisons="$(clevis luks list -d "$dev" 2>/dev/null || true)"
grep -q '"pcr_ids":"7"' <<<"$liaisons" || ko "registre PCR 7 absent de la liaison (ou autres registres présents)"
grep -q '"pcr_bank":"sha256"' <<<"$liaisons" || ko "banque sha256 absente"
grep -q "$tang_a" <<<"$liaisons" || ko "Tang A absent de la liaison"
grep -q "$tang_b" <<<"$liaisons" || ko "Tang B absent de la liaison"
grep -Eq '"t":2' <<<"$liaisons" || ko "seuil racine différent de 2 (politique plate ?)"

# 3. Repli de Shamir : un emplacement LUKS2 distinct de la liaison clevis (E-04 pt 5) — vérification du NOMBRE d'emplacements seulement
emplacements="$(cryptsetup luksDump "$dev" | grep -cE '^ +[0-9]+: luks2')"
[[ "$emplacements" -ge 2 ]] || ko "moins de deux emplacements : pas d'emplacement de repli"

# 4. Joignabilité de Tang : depuis le réseau de gestion seulement (E-04 pt 3) — cette vérification se fait AUSSI depuis le réseau des
#    usagers par un opérateur (elle doit y échouer) ; ici, depuis le nœud (réseau de gestion) elle doit réussir.
for t in "$tang_a" "$tang_b"; do curl -fsS --max-time 5 "$t/adv" >/dev/null || ko "Tang $t injoignable depuis ce nœud"; done

if [[ "$ecarts" -eq 0 ]]; then echo "CONFORME (lecture seule) : nœud $(hostname) / $dev"; else echo "$ecarts écart(s)" >&2; exit 1; fi
