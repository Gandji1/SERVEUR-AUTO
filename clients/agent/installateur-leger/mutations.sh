#!/usr/bin/env bash
# Mutations de l'installateur léger : chacune casse UNE protection ; l'essai tests/clients/installateur-leger.test.ts
# doit alors être ROUGE. Le fichier est restauré (git checkout) après chaque mutation, et à la sortie.
#   bash clients/agent/installateur-leger/mutations.sh [CONFIG_VITEST]
set -uo pipefail
ICI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RACINE="$(cd "$ICI/../../.." && pwd)"
CONFIG="${1:-$RACINE/vitest.config.ts}"
cd "$RACINE" || exit 1
MUTES=(clients/agent/installateur-leger/installer-linux.sh clients/agent/installateur-leger/installer-macos.sh
  clients/agent/installateur-leger/installer-windows.ps1 clients/agent/installateur-leger/publier.sh infra/livraison/construire.sh)
restaurer() { git checkout -q -- "${MUTES[@]}"; }
trap restaurer EXIT
muter() { # fichier ancien nouveau
  python3 -I - "$1" "$2" "$3" <<'PY'
import sys
p, a, b = sys.argv[1:4]
t = open(p, encoding='utf-8').read()
if a.startswith('LIGNES:'):  # supprime toutes les lignes qui contiennent le motif
    mot = a[7:]
    assert mot in t, "motif absent : " + mot
    open(p, 'w', encoding='utf-8').write(''.join(l for l in t.splitlines(True) if mot not in l))
    sys.exit(0)
assert a in t, "motif absent : " + a
b = b.replace('@@REMPLIR@@', 'x' * 1100000)  # un argument de ligne de commande est limité : le remplissage se fait ici
open(p, 'w', encoding='utf-8').write(t.replace(a, b, 1))
PY
}
ECHECS=0
essai() { # nom fichier ancien nouveau [fichier-test]
  local nom=$1 fichier=$2 test=${5:-tests/clients/installateur-leger.test.ts}
  [[ -z "${SEULEMENT:-}" || "$nom" =~ $SEULEMENT ]] || return 0   # SEULEMENT='motif' : ne rejoue que les mutations dont le nom correspond
  restaurer
  if ! muter "$fichier" "$3" "$4"; then echo "MUTATION IMPOSSIBLE : $nom"; ECHECS=$((ECHECS + 1)); return; fi
  if SOUVERAIN_AGENT=h46 npx vitest run -c "$CONFIG" "$test" >"/tmp/h46-mut.log" 2>&1; then
    echo "SURVIVANTE (test resté vert) : $nom"; ECHECS=$((ECHECS + 1))
  else
    echo "ROUGE (détectée) : $nom"
  fi
  restaurer
}
L=clients/agent/installateur-leger/installer-linux.sh
M=clients/agent/installateur-leger/installer-macos.sh
W=clients/agent/installateur-leger/installer-windows.ps1
P=clients/agent/installateur-leger/publier.sh
essai "somme non vérifiée (Linux)" $L 'if [ "$REEL" != "$SOMME_PAQUET" ]; then' 'if false; then'
essai "installation malgré une somme fausse (Linux)" $L 'refus 5 "SOMME FAUSSE' 'echo "SOMME FAUSSE'
essai "adresse externe acceptée par une option --url (Linux)" $L '    --aide | -h | --help) aide ;;' '    --url) URL_PAQUET=$2; shift ;;
    --aide | -h | --help) aide ;;'
essai "adresse externe acceptée par l'environnement (Linux)" $L 'OUI=non HORS_LIGNE=non LOCAL='"''" 'URL_PAQUET=${URL_EXTERNE:-$URL_PAQUET}; OUI=non HORS_LIGNE=non LOCAL='"''"
essai "redirection suivie (Linux)" $L 'curl -q -fsS --proto "=$PROTO" --max-redirs 0' 'curl -q -fsSL --proto "=$PROTO"'
essai "non idempotent : rejoue le téléchargement (Linux)" $L 'rien à faire."; exit 0; fi
    if dpkg' 'rien à faire."; fi
    if dpkg'
essai "installateur de plus d'un Mio (Linux)" $L '#!/bin/sh' "#!/bin/sh
# @@REMPLIR@@"
essai "script sans refus quand l'adresse manque (Linux, tous les refus « non publié » retirés)" $L 'LIGNES:installateur non publié' ''
essai "installation sans accord de la personne (Linux)" $L 'OUI=non HORS_LIGNE=non' 'OUI=oui HORS_LIGNE=non'
essai "http accepté sans mode essai (Linux)" $L '[ "$HTTP_ESSAI" = oui ] || refus 3 "adresse non sécurisée dans cet installateur (https exigé)"' ':'
essai "retour en arrière accepté (Linux)" $L 'if dpkg --compare-versions "$INSTALLE" gt "$VERSION_PAQUET"; then refus 6' 'if false; then refus 6'
essai "mauvaise architecture acceptée (macOS)" $M '[ "$ARCH" = "$ARCH_PAQUET" ] || refus 4' ': || refus 4'
essai "non idempotent (macOS)" $M 'if [ "$INSTALLE" = "$VERSION_PAQUET" ]; then echo' 'if false; then echo'
essai "somme non vérifiée (macOS)" $M 'if [ "$REEL" != "$SOMME_PAQUET" ]; then' 'if false; then'
essai "adresse du paquet non contrôlée à la publication" $P '[ "${URL##*/}" = "$NOM" ] ||' 'true ||'
essai "http accepté à la publication sans --essai-http" $P "else RE='^https://'; fi" "else RE='^https?://'; fi"
essai "somme non incrustée à la publication" $P '-e "s|^SOMME_PAQUET=.*|SOMME_PAQUET='"'"'$SOMME'"'"'|"' ''
essai "redirection permise (Windows)" $W '-MaximumRedirection 0' '-MaximumRedirection 5'
essai "installation muette (Windows)" $W "'/qb'" "'/qn'"
essai "somme sans refus (Windows)" $W 'Refus 5 "SOMME FAUSSE' 'Write-Host "SOMME FAUSSE'
essai "livraison sans utilisateur/" infra/livraison/construire.sh '  utilisateur
}' '}' tests/infra/livraison.test.ts
if [ "$ECHECS" -eq 0 ]; then echo "TOUTES les mutations sont détectées"; else echo "$ECHECS mutation(s) non détectée(s)"; exit 1; fi
