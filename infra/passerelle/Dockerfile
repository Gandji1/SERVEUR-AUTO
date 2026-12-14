# T2-05 — passerelle HTTPS : Caddy 2 (ADR-03) + Coraza avec règles OWASP CRS (ADR-31), construit avec xcaddy.
# Modules figés par versions.lock (PKI-03 : « module Caddy audité et figé ») :
#   coraza-caddy (SEC-10), caddy-dns/powerdns (validation DNS-01 des noms génériques seulement, E-18 §3),
#   caddy-ratelimit (PKI-08, point de décision : module ajouté).
# Derrière un mandataire TLS : docker build --secret id=ca,src=<bundle de certificats> (jamais copié dans l'image).
ARG CONSTRUCTEUR=mirror.gcr.io/library/caddy:2.11.9-builder@sha256:8e55b867a920d1aa86d7889e73a4e06740443d6d8d7c85580f648af860c6169c
ARG EXECUTION=mirror.gcr.io/library/caddy@sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b
FROM ${CONSTRUCTEUR} AS construction
RUN --mount=type=secret,id=ca,required=false \
    if [ -s /run/secrets/ca ]; then export SSL_CERT_FILE=/run/secrets/ca; fi; \
    xcaddy build v2.11.9 \
      --with github.com/corazawaf/coraza-caddy/v2@v2.7.0 \
      --with github.com/caddy-dns/powerdns@v1.0.2 \
      --with github.com/mholt/caddy-ratelimit@v0.1.0 \
      --output /usr/bin/caddy

# Empreintes h1: de versions.lock (passées par construire.sh) : la construction échoue si un module construit
# n'a pas l'empreinte figée (module altéré ou version déplacée). Étape séparée : le cache de xcaddy est conservé.
ARG H1_CORAZA
ARG H1_POWERDNS
ARG H1_RATELIMIT
RUN set -eu; info=$(go version -m /usr/bin/caddy); \
    verifier() { \
      if [ -z "$3" ]; then echo "empreinte absente pour $1" >&2; exit 1; fi; \
      printf '%s\n' "$info" | grep -qF "dep	$1	$2	$3" || { echo "empreinte inattendue pour $1 $2" >&2; exit 1; }; \
    }; \
    verifier github.com/corazawaf/coraza-caddy/v2 v2.7.0 "$H1_CORAZA"; \
    verifier github.com/caddy-dns/powerdns v1.0.2 "$H1_POWERDNS"; \
    verifier github.com/mholt/caddy-ratelimit v0.1.0 "$H1_RATELIMIT"

FROM ${EXECUTION}
COPY --from=construction /usr/bin/caddy /usr/bin/caddy
COPY appliquer.sh demarrer.sh purger-journal.sh /usr/local/bin/
# Configuration initiale : seulement l'administration sur socket et le stockage ; la passerelle ne sert rien tant
# qu'aucune configuration n'a été appliquée depuis le registre.
COPY initial.caddyfile /etc/caddy/Caddyfile
RUN chmod 0755 /usr/local/bin/appliquer.sh /usr/local/bin/demarrer.sh /usr/local/bin/purger-journal.sh
# PKI-07 : au démarrage (donc au redémarrage), la dernière configuration valide conservée.
ENTRYPOINT ["/usr/local/bin/demarrer.sh"]
