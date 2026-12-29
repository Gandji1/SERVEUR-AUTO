# Image du plan de contrôle (apps/api) : multi-étapes, utilisateur non root, aucun secret.
# Construction : infra/images/construire.sh api (contexte = racine du dépôt ; filtre : Dockerfile.dockerignore).
# Base : image officielle Node figée par empreinte, tirée du miroir (Docker Hub est saturé ici). Node 26.13.1 =
# versions.lock [node] (le contrôle tests/infra/images-application.test.ts refuse tout écart de version).
# L'empreinte ci-dessous est celle de l'index multi-architecture de l'étiquette 26.13.1-slim, relevée le 2026-12-29 ;
# versions.lock ne porte pas d'image pour [node] : son ajout par relever.py est une décision du MOA (T2-06).
# Ni publication ni signature ici : la chaîne signée (T2-06) reprend l'image et la signe par sa propre clé.
ARG NODE=mirror.gcr.io/library/node:26.13.1-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5

FROM ${NODE} AS construction
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY contracts/package.json contracts/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
# Derrière un mandataire TLS : docker build --secret id=ca,src=<bundle> (lu seulement ici, jamais copié dans l'image).
RUN --mount=type=secret,id=ca,required=false \
    if [ -s /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    npm ci --ignore-scripts --no-audit --no-fund
COPY contracts contracts
COPY apps/api apps/api
RUN npx --no-install tsc -b apps/api

FROM ${NODE} AS execution
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY contracts/package.json contracts/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN --mount=type=secret,id=ca,required=false \
    if [ -s /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund --logs-max=0 --workspace apps/api --include-workspace-root=false \
 && rm -rf /root/.npm /tmp/*
COPY --from=construction /app/contracts contracts
COPY --from=construction /app/apps/api/dist apps/api/dist
COPY apps/api/migrations apps/api/migrations
# Modèle d'espace locataire lu par le moteur de déploiement (SOUVERAIN_MODELE_ESPACE) : donnée publique du dépôt.
COPY infra/platform/admission/espace-locataire.yaml infra/platform/admission/espace-locataire.yaml
ARG REVISION=inconnue
LABEL org.opencontainers.image.title="souverainnet-api" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="UNLICENSED"
# Profil : AUCUNE valeur par défaut (prod, échec fermé, quand SOUVERAIN_PROFIL est absent). Seule l'adresse d'écoute
# est posée : dans un conteneur, la boucle locale ne serait pas joignable.
ENV SOUVERAIN_ECOUTE=0.0.0.0:8080 \
    SOUVERAIN_MODELE_ESPACE=/app/infra/platform/admission/espace-locataire.yaml
# Utilisateur « node » de l'image officielle, désigné par son numéro (Kubernetes vérifie runAsNonRoot par le numéro).
USER 1000:1000
EXPOSE 8080
# L'API n'a pas de route de santé dédiée : une requête sans jeton doit recevoir 401 (le serveur répond).
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/api/v1/jobs').then((r)=>process.exit(r.status===401?0:1),()=>process.exit(1))"]
ENTRYPOINT ["node", "apps/api/dist/principal.js"]
