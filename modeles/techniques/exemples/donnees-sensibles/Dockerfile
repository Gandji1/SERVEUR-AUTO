# Application d'exemple du modèle « donnees-sensibles » (APP-10). Contexte de construction : modeles/techniques/exemples
# (docker build -f donnees-sensibles/Dockerfile modeles/techniques/exemples). Aucune dépendance : Node seul.
ARG BASE=mirror.gcr.io/library/node:26.13.1-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5
FROM ${BASE}
ARG ETAPE=1
ARG SANTE=ok
WORKDIR /app
COPY commun/ /app/commun/
COPY donnees-sensibles/ /app/
ENV MODELE=donnees-sensibles ETAPE_SCHEMA=${ETAPE} SANTE_EXEMPLE=${SANTE} NODE_ENV=production
# Les modules de l'exemple importent « ../commun/ » : à la racine de l'image, /commun pointe sur /app/commun.
RUN ln -s /app/commun /commun
USER 65532
EXPOSE 8080
CMD ["node", "/app/commun/serveur.mjs"]
