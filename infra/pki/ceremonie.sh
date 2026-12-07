#!/usr/bin/env bash
# T2-04 — PKI-04 : répétition scriptée de la cérémonie des clés (procédure : docs/securite/ceremonie-cles.md).
# Les clés sont ÉPHÉMÈRES : générées à la volée dans <dossier> (jamais dans le dépôt), supprimées par l'appelant.
# Aucune clé réelle ne passe ici (ENG-10). Ce script ne signe, n'approuve ni ne valide rien au nom de quiconque.
#
# Environnement : CONTRAINTE  valeur nameConstraints (produite par apps/api/src/domaine/pki.ts : versOpenssl) ;
#                 PASSE_RACINE phrase de passe de la clé de racine (éphémère, fournie par l'appelant) ;
#                 TEMOIN      libellé du témoin consigné au journal (obligatoire) ;
#                 SANS_CONTRAINTE=1 émet un intermédiaire NON contraint (témoin d'essai, jamais en production).
# Usage : ceremonie.sh <commande> <dossier> [arguments] — commandes : voir le bas du fichier.
set -euo pipefail
cmd=${1:?commande}
d=${2:?dossier}
shift 2 || true
: "${TEMOIN:?TEMOIN obligatoire : cérémonie sans témoin impossible (PKI-04)}"
mkdir -p "$d"
journal() { printf '%s | témoin=%s | %s\n' "$(date -u +%FT%TZ)" "$TEMOIN" "$*" >>"$d/journal-ceremonie.txt"; }
empreinte() { openssl x509 -in "$1" -noout -fingerprint -sha256 | sed 's/.*=//'; }
cle() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 "$@" 2>/dev/null; }
serie() { printf '0x%s' "$(openssl rand -hex 8)"; }

# Racine hors ligne : clé chiffrée par PASSE_RACINE ; certificat auto-signé contraint, critique.
racine() { # <nom> [jours]
  local nom=$1 jours=${2:-3650}
  : "${PASSE_RACINE:?}" "${CONTRAINTE:?}"
  mkdir -p "$d/$nom"
  cle -aes256 -pass env:PASSE_RACINE -out "$d/$nom/cle.pem"
  openssl req -x509 -new -key "$d/$nom/cle.pem" -passin env:PASSE_RACINE -days "$jours" -set_serial "$(serie)" \
    -subj "/CN=Racine SouverainNet (essai $nom)" -out "$d/$nom/cert.pem" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "nameConstraints=$CONTRAINTE"
  journal "racine $nom créée, empreinte $(empreinte "$d/$nom/cert.pem")"
}

# Intermédiaire d'une région : clé en ligne (en production : module matériel, ou chiffrée et déverrouillée par Tang, E-18 §2).
intermediaire() { # <racine> <nom> [jours]
  local r=$1 nom=$2 jours=${3:-730}
  : "${PASSE_RACINE:?}"
  mkdir -p "$d/$nom"
  cle -out "$d/$nom/cle.pem"
  openssl req -new -key "$d/$nom/cle.pem" -subj "/CN=Intermediaire $nom (essai)" -out "$d/$nom/csr.pem"
  local ext
  ext="basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n"
  if [ "${SANS_CONTRAINTE:-0}" != 1 ]; then ext="${ext}nameConstraints=${CONTRAINTE:?}\n"; fi
  openssl x509 -req -in "$d/$nom/csr.pem" -CA "$d/$r/cert.pem" -CAkey "$d/$r/cle.pem" -passin env:PASSE_RACINE \
    -days "$jours" -set_serial "$(serie)" -out "$d/$nom/cert.pem" -extfile <(printf "$ext") 2>/dev/null
  cat "$d/$nom/cert.pem" "$d/$r/cert.pem" >"$d/$nom/chaine.pem"
  journal "intermédiaire $nom signé par $r, empreinte $(empreinte "$d/$nom/cert.pem")"
}

# Feuille signée par <émetteur> ; <san> au format openssl (DNS:a.bni, IP:…, email:…). Émetteur = racine : mot de passe requis.
feuille() { # <émetteur> <nom> <san> [jours]
  local e=$1 nom=$2 san=$3 jours=${4:-30} pass=()
  mkdir -p "$d/$nom"
  [ "$e" = "${RACINE_NOM:-racine}" ] && pass=(-passin env:PASSE_RACINE)
  cle -out "$d/$nom/cle.pem"
  openssl req -new -key "$d/$nom/cle.pem" -subj "/CN=$nom" -out "$d/$nom/csr.pem"
  openssl x509 -req -in "$d/$nom/csr.pem" -CA "$d/$e/cert.pem" -CAkey "$d/$e/cle.pem" "${pass[@]}" \
    -days "$jours" -set_serial "$(serie)" -out "$d/$nom/cert.pem" \
    -extfile <(printf 'basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=%s\n' "$san") 2>/dev/null
  journal "feuille $nom émise par $e"
}

# Deux copies scellées de la racine : empreintes identiques vérifiées, clé retirée du poste de travail.
sceller_racine() { # <racine>
  local r=$1
  for lieu in lieu-A lieu-B; do
    mkdir -p "$d/hors-ligne/$lieu"
    cp "$d/$r/cle.pem" "$d/$r/cert.pem" "$d/hors-ligne/$lieu/"
  done
  local a b
  a=$(sha256sum <"$d/hors-ligne/lieu-A/cle.pem") b=$(sha256sum <"$d/hors-ligne/lieu-B/cle.pem")
  [ "$a" = "$b" ] || { echo "copies divergentes" >&2; exit 1; }
  shred -u "$d/$r/cle.pem" 2>/dev/null || rm -f "$d/$r/cle.pem"
  journal "racine $r : 2 copies scellées (lieu-A, lieu-B), clé retirée du poste en ligne"
}

# Restitue la clé de racine depuis un lieu, le temps d'une opération (renouvellement, révocation).
sortir_racine() { # <racine> <lieu>
  cp "$d/hors-ligne/$2/cle.pem" "$d/$1/cle.pem"
  journal "racine $1 sortie du coffre $2 pour une opération"
}

# Compromission d'un intermédiaire : la racine signe une liste de révocation qui le nomme (E-18 §2).
revoquer() { # <racine> <intermédiaire>
  local r=$1 i=$2
  : "${PASSE_RACINE:?}"
  mkdir -p "$d/$r/ca"
  : >"$d/$r/ca/index.txt"
  printf '01\n' >"$d/$r/ca/crlnumber"
  cat >"$d/$r/ca/openssl.cnf" <<EOF
[ca]
default_ca = c
[c]
database = $d/$r/ca/index.txt
crlnumber = $d/$r/ca/crlnumber
default_md = sha256
default_crl_days = 7
EOF
  openssl ca -config "$d/$r/ca/openssl.cnf" -cert "$d/$r/cert.pem" -keyfile "$d/$r/cle.pem" -passin env:PASSE_RACINE \
    -revoke "$d/$i/cert.pem" -crl_reason keyCompromise 2>/dev/null
  openssl ca -config "$d/$r/ca/openssl.cnf" -cert "$d/$r/cert.pem" -keyfile "$d/$r/cle.pem" -passin env:PASSE_RACINE \
    -gencrl -out "$d/$r/crl.pem" 2>/dev/null
  journal "intermédiaire $i révoqué par $r (keyCompromise), liste $(openssl crl -in "$d/$r/crl.pem" -noout -fingerprint -sha256 | sed 's/.*=//')"
}

# Liste de révocation VIDE d'une autorité d'émission (intermédiaire) : OpenSSL en exige une par maillon (-crl_check_all).
liste_vide() { # <intermédiaire>
  local i=$1
  mkdir -p "$d/$i/ca"
  : >"$d/$i/ca/index.txt"
  printf '01\n' >"$d/$i/ca/crlnumber"
  printf '[ca]\ndefault_ca = c\n[c]\ndatabase = %s\ncrlnumber = %s\ndefault_md = sha256\ndefault_crl_days = 7\n' \
    "$d/$i/ca/index.txt" "$d/$i/ca/crlnumber" >"$d/$i/ca/openssl.cnf"
  openssl ca -config "$d/$i/ca/openssl.cnf" -cert "$d/$i/cert.pem" -keyfile "$d/$i/cle.pem" -gencrl -out "$d/$i/crl.pem" 2>/dev/null
  journal "liste de révocation vide émise par $i"
}

"$cmd" "$@"
