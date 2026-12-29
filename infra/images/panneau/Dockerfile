# Image du panneau d'administration (apps/web) : construction statique (Vite, mode production : aucune source de
# démonstration, T1-10) servie par Caddy 2.11.9 (composant déjà retenu, ADR-03 : aucun composant nouveau, ENG-01).
# Même contrat de construction que l'image de l'API : infra/images/construire.sh panneau (contexte = racine du dépôt).
# Caddy sert les fichiers et relaie /api (y compris le WebSocket /api/v1/events) vers le service de l'API : le panneau
# et l'API partagent l'origine (SOUVERAIN_PANNEAU_ORIGINE), sans CORS. Ni publication ni signature ici (T2-06).
ARG NODE=mirror.gcr.io/library/node:26.13.1-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5
# Empreinte de versions.lock [caddy] (image « caddy » 2.11.9), tirée du miroir.
ARG CADDY=mirror.gcr.io/library/caddy@sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b

FROM ${NODE} AS construction
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY contracts/package.json contracts/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN --mount=type=secret,id=ca,required=false \
    if [ -s /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    npm ci --ignore-scripts --no-audit --no-fund
COPY contracts contracts
COPY apps/web apps/web
RUN npx --no-install tsc -b contracts \
 && npm --workspace apps/web run build -- --mode production

FROM ${CADDY}
COPY --from=construction /app/apps/web/dist /srv
COPY infra/images/panneau/Caddyfile /etc/caddy/Caddyfile
ARG REVISION=inconnue
LABEL org.opencontainers.image.title="souverainnet-panneau" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="UNLICENSED"
# Service de l'API dans la grappe (valeur de la grappe d'essai ; à surcharger par le manifeste si le nom diffère).
ENV SOUVERAIN_API_AMONT=souverain-api.souverain-controle.svc:8080 \
    XDG_DATA_HOME=/tmp/caddy-data XDG_CONFIG_HOME=/tmp/caddy-config
USER 10001:10001
EXPOSE 8080
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
