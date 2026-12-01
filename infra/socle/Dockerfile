# Socle de site (AUT-01) en simulation : une image, versions figées (ADR-01, ADR-10/43, ADR-44, ADR-25).
# Construite AVEC Internet ; les conteneurs tournent ensuite sur un réseau SANS Internet (OBS-07).
FROM mirror.gcr.io/library/ubuntu@sha256:d66b366dac61b575bee2aef07e9c26e8070096fbe84a3d4d3eb0da069b5d76db
ARG DEBIAN_FRONTEND=noninteractive
RUN echo 'Acquire::Retries "8";' > /etc/apt/apt.conf.d/80-reprises \
 && apt-get update -qq && apt-get install -y -qq --no-install-recommends \
      chrony=4.8-2ubuntu1 tang=15-3ubuntu1 clevis=20-1ubuntu2 kea-dhcp4-server=3.0.3-1 \
      pdns-recursor=5.3.5-1 skopeo=1.21.0~pre1-2build1 socat=1.8.1.1-1ubuntu0.1 \
      bind9-dnsutils python3 dpkg-dev apt-utils gnupg ca-certificates
RUN mkdir -p /srv/miroir/deb && cd /srv/miroir/deb && apt-get download -qq hello=2.10-5build1 \
 && dpkg-scanpackages --multiversion . /dev/null > Packages 2>/dev/null \
 # OBS-07 : dépôt SIGNÉ. La clé de signature de la simulation est créée ici, sert une fois, puis est détruite : seule
 # la clé publique reste (installée chez les clients). Sur le banc, la signature est faite hors ligne par le MOA.
 && apt-ftparchive release . > Release \
 && export GNUPGHOME=/tmp/gnupg-depot && mkdir -m 700 "$GNUPGHOME" \
 && gpg --batch -q --passphrase '' --quick-gen-key 'Depot SouverainNet (simulation)' ed25519 sign never \
 && gpg --batch -q --yes --clearsign -o InRelease Release \
 && gpg --batch -q --export > /usr/share/keyrings/souverain-depot.gpg \
 && rm -rf "$GNUPGHOME" \
 && rm -rf /var/lib/apt/lists/*
COPY socle/ /etc/socle/
ENTRYPOINT ["/etc/socle/demarrer.sh"]
