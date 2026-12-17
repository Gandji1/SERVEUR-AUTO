# PRF-04 : image du banc de mesure (iperf3 réel, client et serveur). Base figée par empreinte via mirror.gcr.io ;
# iperf3 épinglé. Banc de développement seulement : ne dit rien d'une liaison réelle (non vérifié sur matériel).
FROM mirror.gcr.io/library/ubuntu@sha256:d66b366dac61b575bee2aef07e9c26e8070096fbe84a3d4d3eb0da069b5d76db
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      iperf3=3.20-2 iproute2 && rm -rf /var/lib/apt/lists/*
