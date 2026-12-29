#!/usr/bin/env python3
"""Configuration Kea DHCPv4 d'un socle (INF-12, INF-17, ADR-43), rendue depuis la configuration du dépôt.

Usage (python3 -I) : kea.py <modèle.json> <interface> <réseau> <début> <fin> <routeur> <dns,…|-> <ntp,…|-> <bail>

Le modèle (infra/socle/socle/kea-dhcp4.conf) est celui du banc ; seules les valeurs de l'inventaire sont posées : interface,
réseau, plage, routeur, serveurs de noms et de temps, durée de bail. Les baux sont conservés sur disque (memfile persistant) :
le banc les garde en mémoire seulement. Sortie : JSON sur la sortie standard.
"""

import json
import sys


def main(argv):
    if len(argv) != 10:
        print(__doc__, file=sys.stderr)
        return 2
    _, modele, interface, reseau, debut, fin, routeur, dns, ntp, bail = argv
    with open(modele, encoding="utf-8") as f:
        conf = json.load(f)
    d = conf["Dhcp4"]
    d["interfaces-config"] = {"interfaces": [interface]}
    d["lease-database"] = {"type": "memfile", "persist": True, "name": "/var/lib/kea/kea-leases4.csv"}
    d["valid-lifetime"] = int(bail)
    options = [o for o in d.get("option-data", []) if o["name"] not in ("domain-name-servers", "ntp-servers")]
    if dns != "-":
        options.append({"name": "domain-name-servers", "data": ", ".join(dns.split(","))})
    if ntp != "-":
        options.append({"name": "ntp-servers", "data": ", ".join(ntp.split(","))})
    d["option-data"] = options
    d["subnet4"] = [
        {
            "id": 1,
            "subnet": reseau,
            "pools": [{"pool": f"{debut} - {fin}"}],
            "option-data": [{"name": "routers", "data": routeur}],
        }
    ]
    json.dump(conf, sys.stdout, indent=2, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
