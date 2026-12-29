# Application d'exemple du modèle « PHP avec MariaDB » (APP-10). Contexte : modeles/techniques/exemples
# (docker build -f php-mariadb/Dockerfile modeles/techniques/exemples). Extension mysqli compilée depuis les sources
# livrées dans l'image PHP : aucun accès réseau à la construction.
ARG BASE=mirror.gcr.io/library/php:8.4-cli
FROM ${BASE}
ARG ETAPE=1
ARG SANTE=ok
RUN docker-php-ext-install -j2 mysqli >/dev/null && rm -rf /tmp/pear /usr/src/php.tar.xz
WORKDIR /app
COPY php-mariadb/ /app/
ENV ETAPE_SCHEMA=${ETAPE} SANTE_EXEMPLE=${SANTE}
USER 65532
EXPOSE 8080
CMD ["php", "-S", "0.0.0.0:8080", "-t", "/app", "/app/index.php"]
