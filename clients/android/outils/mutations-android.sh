#!/usr/bin/env bash
# Mutations du noyau Android (ENG-07) : chaque mutation est appliquée à une COPIE du module, `gradle :noyau:test` doit
# devenir ROUGE ; les sources du dépôt ne sont jamais modifiées. Sortie : « M<n> ROUGE|VERTE|NECOMPILEPAS <intitulé> ».
set -u
ici="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"; bilan="$tmp/bilan"; : > "$bilan"; trap 'rm -rf "$tmp"' EXIT
K=noyau/src/main/kotlin/net/souverain/client
muter() { # numéro, intitulé, fichier, motif-python (regex), remplacement
  local n="$1" titre="$2" f="$3" re="$4" rep="$5"
  rm -rf "$tmp/c"; mkdir "$tmp/c"
  (cd "$ici" && tar cf - settings.gradle.kts build.gradle.kts noyau/build.gradle.kts noyau/src) | tar xf - -C "$tmp/c"
  python3 -I - "$tmp/c/$f" "$re" "$rep" <<'P' || { echo "M$n MOTIF-ABSENT $titre" | tee -a "$bilan"; return; }
import re,sys
p,motif,rep=sys.argv[1:4]
s=open(p,encoding='utf-8').read()
t,n=re.subn(motif,rep,s,count=1,flags=re.S)
if n!=1: sys.exit(1)
open(p,'w',encoding='utf-8').write(t)
P
  local sortie
  muter_resultat() { echo "$1" | tee -a "$bilan"; }
  sortie="$(cd "$tmp/c" && gradle :noyau:test --no-daemon -q 2>&1)"; local code=$?
  if [ $code -eq 0 ]; then muter_resultat "M$n VERTE $titre"
  elif echo "$sortie" | grep -q "compileKotlin\|compileTestKotlin\|^e: "; then muter_resultat "M$n NECOMPILEPAS $titre"
  else muter_resultat "M$n ROUGE $titre"; fi
}
muter 1 "CLI-28 : DNS chiffré tenté avant le relais" $K/Repli.kt 'relais\(Etape\.RELAIS_PASSERELLE, plan\.domaines\[0\], nom, essais\)\?\.let \{ return fin\(Etape\.RELAIS_PASSERELLE, it, emptyList\(\)\) \}' '/* mute */'
muter 2 "CLI-21 : une seule passerelle essayée" $K/Repli.kt 'for \(p in plan\.passerelles\) \{' 'for (p in plan.passerelles.take(1)) {'
muter 3 "CLI-12 : signature non vérifiée" $K/Configuration.kt 'if \(!Signatures\.verifier\(contenu, signatures, confiance\)\) throw ErreurConfiguration\("signature absente ou invalide"\)' ''
muter 4 "CLI-12 : retour en arrière admis" $K/Configuration.kt 'c\.serie <= serieCourante' 'c.serie < serieCourante'
muter 5 "CLI-19 : décision sans consentement admise" $K/Politique.kt 'if \(!j\.optBoolean\("consentement_organisation", false\)\) return null' ''
muter 6 "INV-02 : échec du DNS chiffré repli sur le système" $K/Proxy.kt 'resolveur\.resoudre\(hote\)\.first\(\)' 'try { resolveur.resoudre(hote).first() } catch (e: Exception) { systeme(hote) }'
muter 7 "CLI-01 : réseau local atteignable par le proxy" $K/Proxy.kt 'adresse\.isLoopbackAddress \|\| adresse\.isAnyLocalAddress \|\| adresse\.isLinkLocalAddress \|\| adresse\.isSiteLocalAddress' 'false'
muter 8 "CLI-14 : le proxy accepte tout port" $K/Proxy.kt 'port !in portsAutorises \|\| ' ''
muter 9 "CLI-12 : Ed25519 de repli accepte tout" $K/Signature.kt 'return encoder\(calcule\)\.contentEquals\(r\)' 'return true'
muter 10 "AUT-16 : deux bureaux identiques admis" $K/Configuration.kt 'domaines\.map \{ it\.bureau \}\.toSet\(\)\.size < 2' 'false'
muter 11 "CLI-21 : une seule passerelle admise" $K/Configuration.kt 'passerelles\.size !in 2\.\.16' 'passerelles.size !in 1..16'
muter 12 "CLI-05 : nom avec séparateur admis" $K/Repli.kt '&&\s*!nom\.startsWith\(.\..\)\s*&&\s*!nom\.endsWith\(.\..\)\s*&&\s*"\.\."\s*!in nom' ''
survivantes="$(grep -vc ' ROUGE ' "$bilan")"
echo "survivantes ou inapplicables : $survivantes"
[ "$survivantes" -eq 0 ]
