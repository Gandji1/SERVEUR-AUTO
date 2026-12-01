# CLU-13, ADR-45 : keepalived (VRRP) des serveurs de contrôle, version figée (versions.lock).
FROM mirror.gcr.io/library/ubuntu@sha256:d66b366dac61b575bee2aef07e9c26e8070096fbe84a3d4d3eb0da069b5d76db
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      keepalived=1:2.3.4-1 iproute2 && rm -rf /var/lib/apt/lists/*
ENTRYPOINT ["keepalived", "--dont-fork", "--log-console", "--use-file", "/etc/keepalived/keepalived.conf"]
