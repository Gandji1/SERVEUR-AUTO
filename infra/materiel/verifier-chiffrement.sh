#!/usr/bin/env bash
# DAT-14 : contrôle du chiffrement au repos d'un nœud. Lit lsblk (et dmsetup) du nœud et sort non-zéro si un
# volume monté (système ou données) n'est pas porté par un volume chiffré (dm-crypt/LUKS).
#
# Ce script LIT ; il ne chiffre rien, ne modifie rien. Il prouve l'état d'un nœud RÉEL quand il est lancé sur
# ce nœud. Sur des sorties fabriquées il ne prouve que sa propre logique : le chiffrement des disques du MOA
# reste « non vérifié sur matériel » tant qu'il n'a pas été exécuté sur chaque nœud (preuve signée du MOA).
#
# Usage : verifier-chiffrement.sh                          (lit lsblk/dmsetup de la machine)
#         verifier-chiffrement.sh --lsblk f.json [--dmsetup-table f.txt]   (sorties déjà relevées)
# Relevé sur le nœud : lsblk --json -o NAME,TYPE,FSTYPE,MOUNTPOINTS ; dmsetup table --target crypt
# Codes : 0 tous les volumes montés sont chiffrés ; 1 au moins un volume en clair ; 2 contrôle impossible
# (sortie illisible, aucun volume monté, outil absent) — jamais confondu avec « chiffré ».
set -euo pipefail

lsblk_f=""; dm_f=""
while [ $# -gt 0 ]; do
  case $1 in
    --lsblk) lsblk_f=${2:?}; shift 2 ;;
    --dmsetup-table) dm_f=${2:?}; shift 2 ;;
    *) echo "usage : $0 [--lsblk fichier.json] [--dmsetup-table fichier.txt]" >&2; exit 2 ;;
  esac
done

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
if [ -z "$lsblk_f" ]; then
  command -v lsblk >/dev/null || { echo "lsblk absent : contrôle impossible" >&2; exit 2; }
  lsblk --json -o NAME,TYPE,FSTYPE,MOUNTPOINTS > "$tmp/lsblk.json" || { echo "lsblk en échec" >&2; exit 2; }
  lsblk_f=$tmp/lsblk.json
fi
if [ -z "$dm_f" ]; then
  if command -v dmsetup >/dev/null; then
    dmsetup table --target crypt > "$tmp/dm.txt" 2>/dev/null || : > "$tmp/dm.txt"
  else
    : > "$tmp/dm.txt"
  fi
  dm_f=$tmp/dm.txt
fi

exec python3 -I - "$lsblk_f" "$dm_f" <<'PY'
import json, sys

# Points de montage exemptés : amorçage seulement (ne portent aucune donnée de locataire).
EXEMPTES = {"/boot", "/boot/efi"}

try:
    arbre = json.load(open(sys.argv[1]))["blockdevices"]
    table = open(sys.argv[2]).read().splitlines()
except Exception as e:  # illisible : on ne conclut pas « chiffré »
    print(f"contrôle impossible : {e}", file=sys.stderr)
    sys.exit(2)

# dmsetup table : « nom: début taille crypt chiffrement clé ... ». Le nom doit exister, le chiffrement
# ne doit pas être « cipher_null » (dm-crypt « chiffrant » avec un chiffre nul ne protège rien).
crypt_dm = {}
for ligne in table:
    champs = ligne.split()
    if len(champs) >= 5 and champs[3] == "crypt":
        crypt_dm[champs[0].rstrip(":")] = champs[4]

montages = []   # (point de montage, chaîne des périphériques de la racine jusqu'au volume monté)
def parcourir(noeud, chaine):
    chaine = chaine + [noeud]
    pts = noeud.get("mountpoints") or ([noeud["mountpoint"]] if noeud.get("mountpoint") else [])
    for p in pts:
        if p:
            montages.append((p, chaine))
    for enfant in noeud.get("children") or []:
        parcourir(enfant, chaine)
for racine in arbre:
    parcourir(racine, [])

concernes = [(p, c) for p, c in montages if p not in EXEMPTES]
if not concernes:
    print("aucun volume monté à contrôler : contrôle impossible", file=sys.stderr)
    sys.exit(2)

en_clair = []
for point, chaine in concernes:
    crypts = [n for n in chaine if n.get("type") == "crypt"]
    if not crypts:
        en_clair.append((point, "aucun volume chiffré sous ce montage"))
        continue
    for n in crypts:
        if n["name"] not in crypt_dm:
            en_clair.append((point, f"{n['name']} n'est pas confirmé par dmsetup (table crypt)"))
        elif crypt_dm[n["name"]].startswith("cipher_null"):
            en_clair.append((point, f"{n['name']} utilise cipher_null : aucun chiffrement"))

for point, motif in en_clair:
    print(f"EN CLAIR  {point} : {motif}", file=sys.stderr)
if en_clair:
    sys.exit(1)
for point, chaine in concernes:
    print(f"chiffré   {point}")
PY
