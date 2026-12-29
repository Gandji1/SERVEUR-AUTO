#!/usr/bin/env bash
# Rôle « registre-images » (ADR-19, OBS-07, AUT-01) : Zot, miroir d'images interne d'une machine du socle. Image de versions.lock
# ([zot]) PAR EMPREINTE ; configuration dérivée de infra/socle/zot.json (modèle du banc) avec TLS (le miroir est joint en https
# par k3s : /etc/rancher/k3s/registries.yaml). Le certificat et la clé du registre sont fournis par le MOA hors dépôt
# (registre-cert.pem, registre-cle.pem dans /etc/souverain/secrets) : l'installateur n'en invente ni n'en génère.
# AMORÇAGE : l'image de Zot ne peut pas venir du registre qu'elle sert. Le MOA choisit (inventaire : registre.amorcage) :
# « present » (déjà chargée dans le moteur), « archive » (archive du dossier de sources, somme déclarée et vérifiée) ou « amont »
# (tirée par empreinte depuis l'hôte de versions.lock, réseau ouvert pendant l'installation seulement). Le contenu des images
# du miroir (images figées de versions.lock, images de l'API et du panneau) est alimenté par le MOA : c'est son miroir.
# NON VÉRIFIÉ : miroir réel d'un site (alimentation complète, signature des images à l'entrée E-28 §3, authentification : le
# banc n'en a pas), jonction avec k3s. Moteur de conteneurs : décision B7 (non installé ici).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_REGISTRE_IMAGES_UNITES="souverain-registre"
ROLE_REGISTRE_IMAGES_FICHIERS="/etc/systemd/system/souverain-registre.service /etc/souverain/registre/config.json /etc/souverain/registre/tls/cert.pem /etc/souverain/registre/tls/cle.pem"

# Référence amont par empreinte (ghcr.io : hôte de la section [zot] de versions.lock, seul usage autorisé d'un hôte amont) et
# étiquette locale que l'unité utilise (jamais tirée : --pull=never).
registre_references() {
  local image empreinte
  image=$(lire_verrou zot image)
  empreinte=$(lire_verrou zot empreinte)
  [ -n "$image" ] || die "$E_VERSION" "image non figée : section [zot] sans image dans $VERSIONS_LOCK"
  [[ "$empreinte" =~ ^sha256:[0-9a-f]{64}$ ]] || die "$E_VERSION" "image [zot] non figée par empreinte (sha256:64 hexadécimaux exigés) : « $empreinte »"
  REGISTRE_REF_AMONT="$image@$empreinte"
  REGISTRE_REF_LOCALE="souverain-zot:$(version_figee zot)"
  MOTEUR=$(moteur_conteneurs)
}

registre_amorcage() {
  local archive charge
  case "$INV_REGISTRE_AMORCAGE" in
    present)
      if [ "$SIMULER" = 1 ]; then journal SIMULER "contrôlerait que $REGISTRE_REF_AMONT est présente dans le moteur, puis la nommerait $REGISTRE_REF_LOCALE"; return 0; fi
      if [ -n "$RACINE" ]; then journal ALERTE "image $REGISTRE_REF_AMONT non contrôlée (arborescence d'essai)"; return 0; fi
      "$MOTEUR" image inspect "$REGISTRE_REF_AMONT" >/dev/null 2>&1 ||
        die "$E_PREREQUIS" "l'image de Zot n'est pas dans le moteur ($REGISTRE_REF_AMONT) : la charger (amorçage « archive »), ou choisir l'amorçage « amont »"
      "$MOTEUR" tag "$REGISTRE_REF_AMONT" "$REGISTRE_REF_LOCALE"
      ;;
    amont)
      if [ "$SIMULER" = 1 ]; then journal SIMULER "tirerait $REGISTRE_REF_AMONT par empreinte depuis son hôte amont (réseau ouvert), puis la nommerait $REGISTRE_REF_LOCALE"; return 0; fi
      journal ALERTE "amorçage « amont » : image tirée de l'hôte amont de versions.lock, vérifiée par son empreinte ; à utiliser une seule fois, réseau ouvert"
      if [ -n "$RACINE" ]; then journal ALERTE "image $REGISTRE_REF_AMONT non tirée (arborescence d'essai)"; return 0; fi
      "$MOTEUR" pull "$REGISTRE_REF_AMONT" >/dev/null
      "$MOTEUR" tag "$REGISTRE_REF_AMONT" "$REGISTRE_REF_LOCALE"
      ;;
    archive)
      [ -n "${INV_REGISTRE_ARCHIVE:-}" ] && [ -n "${INV_REGISTRE_ARCHIVE_SHA256:-}" ] || die "$E_INVENTAIRE" "amorçage par archive : registre.archive et registre.archive_sha256 sont exigés"
      [ -n "$INV_SOURCES_LOCALES" ] || die "$E_INVENTAIRE" "amorçage par archive : sources.dossier_local est exigé (dossier où le MOA a déposé l'archive)"
      archive=$(chemin "$INV_SOURCES_LOCALES")/$INV_REGISTRE_ARCHIVE
      if [ "$SIMULER" = 1 ]; then journal SIMULER "vérifierait la somme de $INV_SOURCES_LOCALES/$INV_REGISTRE_ARCHIVE puis chargerait l'image et la nommerait $REGISTRE_REF_LOCALE"; return 0; fi
      [ -f "$archive" ] || die "$E_PREREQUIS" "archive de l'image de Zot absente : $INV_SOURCES_LOCALES/$INV_REGISTRE_ARCHIVE (fichier à fournir par le MOA)"
      verifier_somme "$archive" "$INV_REGISTRE_ARCHIVE_SHA256"
      if [ -n "$RACINE" ]; then journal ALERTE "archive vérifiée mais non chargée (arborescence d'essai)"; return 0; fi
      charge=$("$MOTEUR" load -i "$archive" | sed -n 's/^Loaded image\(: \| ID: \)//p' | tail -n 1)
      [ -n "$charge" ] || die 1 "le moteur n'a rien chargé depuis $INV_REGISTRE_ARCHIVE"
      "$MOTEUR" tag "$charge" "$REGISTRE_REF_LOCALE"
      ;;
  esac
  journal INFO "image de Zot prête ($REGISTRE_REF_LOCALE)"
}

registre_configuration() {
  local tls=$INV_REGISTRE_TLS cert key
  python3 -I - "$DEPOT/infra/socle/zot.json" "$tls" <<'PY' | ecrire_fichier /etc/souverain/registre/config.json 0644
import json, sys
conf = json.load(open(sys.argv[1], encoding="utf-8"))
if sys.argv[2] == "oui":
    conf["http"]["tls"] = {"cert": "/etc/zot/tls/cert.pem", "key": "/etc/zot/tls/cle.pem"}
json.dump(conf, sys.stdout, indent=2)
sys.stdout.write("\n")
PY
  if [ "$tls" = oui ]; then
    cert=$(secret_fourni registre-cert.pem "certificat du registre d'images (PKI du MOA), pour https")
    key=$(secret_fourni registre-cle.pem "clé privée du registre d'images (PKI du MOA)")
    if [ "$SIMULER" = 1 ]; then
      journal SIMULER "installerait le certificat et la clé du registre dans /etc/souverain/registre/tls (clé en 0600)"
    else
      ecrire_fichier /etc/souverain/registre/tls/cert.pem 0644 <"$(chemin "$cert")"
      ecrire_fichier /etc/souverain/registre/tls/cle.pem 0600 <"$(chemin "$key")"
    fi
  else
    journal ALERTE "registre sans TLS (inventaire : registre.tls false) : k3s joint le miroir en https ; à réserver à un essai"
  fi
}

registre_dossiers() {
  creer_dossier /var/lib/souverain/registre 0700
}

registre_unite() {
  ecrire_fichier /etc/systemd/system/souverain-registre.service 0644 <<UNIT
# Écrit par infra/installation (rôle registre-images). Image par étiquette locale (jamais tirée) ; configuration en lecture seule.
[Unit]
Description=Registre d'images Zot (SouverainNet)
After=network-online.target
Wants=network-online.target

[Service]
Restart=always
RestartSec=5s
ExecStartPre=-$MOTEUR rm -f souverain-registre
ExecStart=$MOTEUR run --rm --pull=never --name souverain-registre --network host \\
  --cap-drop=ALL --security-opt no-new-privileges --read-only --tmpfs /tmp \\
  -v /var/lib/souverain/registre:/var/lib/registry -v /etc/souverain/registre:/etc/zot:ro $REGISTRE_REF_LOCALE serve /etc/zot/config.json
ExecStop=$MOTEUR stop -t 10 souverain-registre

[Install]
WantedBy=multi-user.target
UNIT
  service_converger souverain-registre
}

registre_verifier() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "vérifierait que le registre répond sur https://127.0.0.1:5000/v2/"; return 0; fi
  if ! systemd_actif; then journal ALERTE "pas de systemd actif : service du registre non vérifié"; return 0; fi
  local t=0 c sch=https
  [ "$INV_REGISTRE_TLS" = oui ] || sch=http
  until c=$(curl -sk -o /dev/null -m 5 -w '%{http_code}' "$sch://127.0.0.1:5000/v2/" 2>/dev/null) && [ "$c" = 200 ]; do
    t=$((t + 2))
    [ "$t" -le 60 ] || die 1 "le registre ne répond pas (HTTP ${c:-000}) sur $sch://127.0.0.1:5000/v2/ : journalctl -u souverain-registre"
    sleep 2
  done
  journal INFO "registre d'images en service (HTTP 200 sur /v2/)"
}

role_registre_images() {
  a_le_role registre-images || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle registre-images dans l'inventaire"
  [ -n "${INV_REGISTRE_AMORCAGE:-}" ] || die "$E_INVENTAIRE" "bloc registre absent pour $INV_MACHINE"
  registre_references
  etape registre-images amorcage registre_amorcage
  etape registre-images configuration registre_configuration
  etape registre-images dossiers registre_dossiers
  etape registre-images unite registre_unite
  etape registre-images verification registre_verifier
}
