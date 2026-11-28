#!/usr/bin/env bash
# Prototype T0-07 « PKI » (erratum E-18) : racine et intermédiaire contraints, puis certificats feuilles.
# Usage : emettre.sh <dossier> <contrainte : stricte|sans-exclusion-ip>
set -euo pipefail
d=$1; mode=$2; mkdir -p "$d"; cd "$d"
if [ "$mode" = stricte ]; then
  nc='critical,permitted;DNS:bni,permitted;DNS:afriq,permitted;DNS:zeta,permitted;DNS:souverain,permitted;DNS:nete,permitted;DNS:orga,excluded;IP:0.0.0.0/0.0.0.0,excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0,permitted;email:invalid,permitted;URI:invalid'
else
  nc='critical,permitted;DNS:bni,permitted;DNS:afriq,permitted;DNS:zeta,permitted;DNS:souverain,permitted;DNS:nete,permitted;DNS:orga'
fi
cle() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null; }
cle racine.key; cle inter.key
openssl req -x509 -new -key racine.key -days 2 -subj "/CN=Racine SouverainNet (essai)" -out racine.pem \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -addext "nameConstraints=$nc"
openssl req -new -key inter.key -subj "/CN=Intermediaire region mere (essai)" -out inter.csr
openssl x509 -req -in inter.csr -CA racine.pem -CAkey racine.key -CAcreateserial -days 1 -out inter.pem \
  -extfile <(printf "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nnameConstraints=%s\n" "$nc") 2>/dev/null
feuille() { # nom, san
  cle "$1.key"; openssl req -new -key "$1.key" -subj "/CN=$1" -out "$1.csr"
  openssl x509 -req -in "$1.csr" -CA inter.pem -CAkey inter.key -CAcreateserial -days 1 -out "$1.pem" \
    -extfile <(printf "basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=%s\n" "$2") 2>/dev/null
}
feuille boutique DNS:boutique.bni
feuille public DNS:google.com
feuille ippublique IP:8.8.8.8
feuille ipprivee IP:10.0.0.1
feuille courriel email:admin@banque.example
