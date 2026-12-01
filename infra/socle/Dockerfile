# Socle de site (AUT-01) en simulation : une image, versions figées (ADR-01, ADR-10/43, ADR-44, ADR-25).
# Construite AVEC Internet ; les conteneurs tournent ensuite sur un réseau SANS Internet (OBS-07).
FROM mirror.gcr.io/library/ubuntu@sha256:d66b366dac61b575bee2aef07e9c26e8070096fbe84a3d4d3eb0da069b5d76db
ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
      chrony=4.8-2ubuntu1 tang=15-3ubuntu1 clevis=20-1ubuntu2 kea-dhcp4-server=3.0.3-1 \
      pdns-recursor=5.3.5-1 skopeo=1.21.0~pre1-2build1 socat=1.8.1.1-1ubuntu0.1 \
      bind9-dnsutils python3 dpkg-dev ca-certificates \
 && mkdir -p /srv/miroir/deb && cd /srv/miroir/deb && apt-get download -qq hello=2.10-5build1 \
 && dpkg-scanpackages --multiversion . /dev/null > Packages 2>/dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY socle/ /etc/socle/
ENTRYPOINT ["/etc/socle/demarrer.sh"]
