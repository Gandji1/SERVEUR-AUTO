#!/usr/bin/env bash
# Rôle « falco » (SEC-12, ADR-33) : détection à l'exécution sur une machine de la grappe. Image de versions.lock ([falco]) PAR
# EMPREINTE ; règles : infra/securite/falco/regles-souverainnet.yaml (interpréteur de commandes dans un conteneur, lecture de secrets,
# écriture hors des volumes, connexion sortante inattendue), chargées SEULES (-r remplace les règles par défaut : décision à confirmer
# par le MOA, le bruit des règles génériques n'est pas évalué). Les règles sont VALIDÉES par Falco lui-même (falco -V) avant que l'unité
# soit écrite : une règle refusée n'est jamais installée. Alertes en JSON sur la sortie standard, donc dans le journal systemd.
# Capacités : celles de la documentation de Falco pour le pilote eBPF moderne sans privilège total (BPF, PERFMON, SYS_RESOURCE,
# SYS_PTRACE) ; le banc d'essai n'a PAS pu les éprouver (RLIMIT_MEMLOCK, infra/securite/README.md).
# NON VÉRIFIÉ : démarrage de Falco et détection d'un événement réel (noyau avec BTF, pilote eBPF) ; ensemble exact des capacités et des
# montages (socket de containerd de k3s pour le nom des conteneurs) sur le noyau réel ; acheminement des alertes vers la supervision
# (journal systemd → Alloy → Loki : non branché) ; listes de destinations, volumes et secrets à ajuster alors (README de infra/securite).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_FALCO_UNITES="souverain-falco"
ROLE_FALCO_FICHIERS="/etc/systemd/system/souverain-falco.service /etc/souverain/falco/regles-souverainnet.yaml"

falco_image() {
  FALCO_IMAGE=$(image_figee falco "$INV_REGISTRE")
  MOTEUR=$(moteur_conteneurs)
}

falco_tirer() { tirer_image "$MOTEUR" "$FALCO_IMAGE"; }

falco_regles() {
  copier_depot infra/securite/falco/regles-souverainnet.yaml /etc/souverain/falco/regles-souverainnet.yaml
  if [ "$SIMULER" = 1 ]; then journal SIMULER "validerait les règles par « falco -V » (image figée) avant d'écrire l'unité"; return 0; fi
  "$MOTEUR" run --rm --pull=never --network none --cap-drop=ALL -v "$(chemin /etc/souverain/falco)":/regles:ro "$FALCO_IMAGE" \
    falco -V /regles/regles-souverainnet.yaml >/dev/null 2>&1 ||
    die 1 "Falco refuse les règles installées (falco -V /etc/souverain/falco/regles-souverainnet.yaml) : unité non écrite"
  journal INFO "règles validées par Falco"
}

falco_unite() {
  UNITE_PLUS=
  unite_conteneur souverain-falco "Falco, détection à l'exécution" "$FALCO_IMAGE" \
    "--cap-drop=ALL --cap-add=BPF --cap-add=PERFMON --cap-add=SYS_RESOURCE --cap-add=SYS_PTRACE -v /proc:/host/proc:ro -v /etc:/host/etc:ro -v /etc/souverain/falco:/etc/souverain/falco:ro" \
    falco -r /etc/souverain/falco/regles-souverainnet.yaml -o json_output=true -o log_stderr=true
  service_converger souverain-falco
}

falco_verifier() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "vérifierait que souverain-falco est actif"; return 0; fi
  if ! systemd_actif; then journal ALERTE "pas de systemd actif : service Falco non vérifié"; return 0; fi
  sleep 3
  systemctl is-active --quiet souverain-falco || die 1 "souverain-falco n'est pas actif (journalctl -u souverain-falco) : pilote eBPF, capacités ou noyau sans BTF ?"
  journal INFO "Falco actif ; la détection d'un événement réel reste à prouver sur le noyau de la machine (SEC-12)"
}

role_falco() {
  a_le_role falco || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle falco dans l'inventaire"
  falco_image
  etape falco image falco_tirer
  etape falco regles falco_regles
  etape falco unite falco_unite
  etape falco verification falco_verifier
}
