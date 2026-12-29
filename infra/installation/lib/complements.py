#!/usr/bin/env python3
"""Rendus des rôles complémentaires (supervision, pki) : dérivent des modèles du dépôt, n'inventent rien.

Usage (python3 -I) :
  complements.py prometheus <infra/supervision/prometheus/prometheus.yml> <machine>
  complements.py pki <hote> <adresse-ecoute>
  complements.py clamd <adresse> <port> PING|VERSION      → réponse de clamd sur la sortie standard (code 1 si injoignable)
Dépendance : PyYAML (comme l'inventaire .yaml).

prometheus : le modèle du dépôt est celui du BANC (cibles « sup-* »). Le rendu de production garde la collecte du nœud
(agent Alloy local) et la supervision de la supervision (Prometheus, Alertmanager sur la boucle locale), pointe
Alertmanager sur la boucle locale et RETIRE les sources du banc (sites, capteurs, exporteur de grappe, fragments de
l'autonomie) : leurs métriques ne sont branchées à aucune source de production (infra/supervision/README.md, « non vérifié »).
Les règles d'alerte du dépôt sont conservées telles quelles.
pki : configuration step-ca d'une région (même forme que l'essai tests/securite/pki-region-isolee.test.ts) : ACME limité aux
validations locales http-01 et tls-alpn-01 (PKI-10 : jamais dns-01, la région isolée n'a pas la région mère), certificats de site
de 30 jours par défaut (TDR §15.1), TLS 1.2 minimum.
"""

import json
import socket
import sys

import yaml

JOBS_CONSERVES = {"noeuds", "supervision"}


def prometheus(modele, machine):
    with open(modele, encoding="utf-8") as f:
        conf = yaml.safe_load(f)
    for cle in ("scrape_configs", "alerting", "rule_files", "global"):
        if cle not in conf:
            raise SystemExit(f"modèle {modele} modifié : « {cle} » introuvable (adapter l'installateur, ENG-01)")
    conf["alerting"] = {"alertmanagers": [{"static_configs": [{"targets": ["127.0.0.1:9093"]}]}]}
    # Le fragment de l'autonomie (scrape_config_files) ne porte que des cibles du banc.
    conf.pop("scrape_config_files", None)
    conf["rule_files"] = [r for r in conf["rule_files"]]
    jobs = []
    for job in conf["scrape_configs"]:
        if job["job_name"] not in JOBS_CONSERVES:
            continue
        if job["job_name"] == "noeuds":
            job["static_configs"] = [{"targets": ["127.0.0.1:12345"], "labels": {"ressource": machine}}]
        else:
            job["static_configs"] = [{"targets": ["127.0.0.1:9090", "127.0.0.1:9093"]}]
        jobs.append(job)
    if {j["job_name"] for j in jobs} != JOBS_CONSERVES:
        raise SystemExit(f"modèle {modele} modifié : jobs {sorted(JOBS_CONSERVES)} attendus (adapter l'installateur, ENG-01)")
    conf["scrape_configs"] = jobs
    conf["global"]["external_labels"] = dict(conf["global"].get("external_labels", {}))
    sys.stdout.write("# Écrit par infra/installation (rôle supervision) depuis infra/supervision/prometheus/prometheus.yml.\n")
    sys.stdout.write(yaml.safe_dump(conf, sort_keys=False, allow_unicode=True))


def pki(hote, ecoute):
    conf = {
        "root": "/pki/racine.pem",
        "crt": "/pki/intermediaire.pem",
        "key": "/pki/intermediaire-cle.pem",
        "address": f"{ecoute}:9000",
        "dnsNames": [hote],
        "logger": {"format": "text"},
        "db": {"type": "badgerv2", "dataSource": "/data/db"},
        "authority": {
            "provisioners": [
                {
                    "type": "ACME",
                    "name": "acme",
                    "challenges": ["http-01", "tls-alpn-01"],
                    "claims": {"minTLSCertDuration": "5m", "maxTLSCertDuration": "2160h", "defaultTLSCertDuration": "720h"},
                }
            ]
        },
        "tls": {"minVersion": 1.2, "maxVersion": 1.3, "renegotiation": False},
    }
    json.dump(conf, sys.stdout, indent=2)
    sys.stdout.write("\n")


def clamd(adresse, port, commande):
    if commande not in ("PING", "VERSION"):
        raise SystemExit("commande clamd : PING ou VERSION")
    try:
        with socket.create_connection((adresse, int(port)), 5) as s:
            s.settimeout(10)
            s.sendall(b"z" + commande.encode() + b"\0")
            sys.stdout.write(s.recv(4096).decode("utf-8", "replace").strip("\0\n") + "\n")
    except OSError as e:
        print(f"clamd injoignable ({adresse}:{port}) : {e}", file=sys.stderr)
        return 1
    return 0


def main(argv):
    if len(argv) == 4 and argv[1] == "prometheus":
        prometheus(argv[2], argv[3])
    elif len(argv) == 4 and argv[1] == "pki":
        pki(argv[2], argv[3])
    elif len(argv) == 5 and argv[1] == "clamd":
        return clamd(argv[2], argv[3], argv[4])
    else:
        print(__doc__, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
