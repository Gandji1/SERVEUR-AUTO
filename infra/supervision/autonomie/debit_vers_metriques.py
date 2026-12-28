#!/usr/bin/env python3
"""OBS-10 : transforme les sorties d'iperf3 de infra/reseau/mesure-montante.sh (mesures/<région>/<liaison>-<n>.json) en fichier
texte pour le collecteur de fichiers texte d'Alloy. Même lecture que contracts/src/montant.ts (PRF-04) : débit REÇU de chaque
série, MINIMUM des séries d'une liaison. Une série en échec, sans débit ou illisible est ÉCARTÉE et signalée : elle ne devient
jamais un 0 (une liaison sans série valide n'a pas de ligne : « pas de mesure », pas « débit nul »).
Usage : python3 -I debit_vers_metriques.py --dossier mesures/<région> --point-de-vue interieur|observateur --sens montant|descendant
        --sortie /metriques/liaison_debit.prom"""
import argparse
import glob
import json
import os
import re
import sys
import time


def debit_mbps(chemin: str) -> float:
    with open(chemin, encoding="utf-8") as f:
        doc = json.load(f)
    if not isinstance(doc, dict) or "error" in doc:
        raise ValueError("mesure en échec")
    bps = ((doc.get("end") or {}).get("sum_received") or {}).get("bits_per_second")
    if not isinstance(bps, (int, float)) or isinstance(bps, bool) or bps <= 0 or bps != bps or bps == float("inf"):
        raise ValueError("débit absent")
    return bps / 1e6


def collecter(dossier: str) -> tuple[dict[str, float], list[str]]:
    series: dict[str, list[float]] = {}
    ecartees: list[str] = []
    for chemin in sorted(glob.glob(os.path.join(dossier, "*-[0-9]*.json"))):
        m = re.fullmatch(r"([a-z0-9-]{1,63})-\d+\.json", os.path.basename(chemin))
        if not m:
            continue
        try:
            mbps = debit_mbps(chemin)
        except (ValueError, OSError):
            ecartees.append(os.path.basename(chemin))
            continue
        series.setdefault(m.group(1), []).append(mbps)
    return {k: min(v) for k, v in series.items()}, ecartees


def main() -> int:
    a = argparse.ArgumentParser()
    a.add_argument("--dossier", required=True)
    a.add_argument("--point-de-vue", required=True, choices=["interieur", "observateur"])
    a.add_argument("--sens", required=True, choices=["montant", "descendant"])
    a.add_argument("--sortie", required=True)
    o = a.parse_args()
    debits, ecartees = collecter(o.dossier)
    lignes = [
        "# HELP liaison_debit_mbps Débit TCP mesuré par iperf3 (minimum des séries), Mbit/s.",
        "# TYPE liaison_debit_mbps gauge",
    ]
    for liaison, mbps in sorted(debits.items()):
        lignes.append(f'liaison_debit_mbps{{liaison="{liaison}",point_de_vue="{o.point_de_vue}",sens="{o.sens}"}} {mbps:.6f}')
    lignes += [
        "# TYPE liaison_debit_mesure_timestamp_secondes gauge",
        *(
            f'liaison_debit_mesure_timestamp_secondes{{liaison="{l}",point_de_vue="{o.point_de_vue}",sens="{o.sens}"}} {int(time.time())}'
            for l in sorted(debits)
        ),
    ]
    tmp = o.sortie + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write("\n".join(lignes) + "\n")
    os.replace(tmp, o.sortie)  # le collecteur ne lit jamais un fichier à moitié écrit
    for e in ecartees:
        print(f"série écartée : {e}", file=sys.stderr)
    return 0 if debits else 3


if __name__ == "__main__":
    sys.exit(main())
