#!/usr/bin/env python3
"""OBS-09 : contrôle d'une exposition Prometheus (texte) contre le modèle de mesures (modele-mesures.json).
Refuse : nom inconnu dans une famille du modèle (faute de frappe d'un exporteur), valeur illisible, NaN ou infinie, valeur hors de
la plage physique, série sans l'étiquette `ressource`. Avec --complet, signale aussi les mesures du modèle absentes.
Ce contrôle prouve la FORME d'une exposition, jamais l'exactitude d'une mesure (un capteur faux mais plausible passe).
Usage : python3 -I verifier_mesures.py [--modele fichier.json] [--complet] [fichier|-]   — code 0 si aucune anomalie, 1 sinon."""
import argparse
import json
import math
import re
import sys

LIGNE = re.compile(r"^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{([^}]*)\})?\s+(\S+)(\s+\d+)?$")
ETIQ = re.compile(r'([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"')


def verifier(texte: str, modele: dict, complet: bool = False) -> list[str]:
    par_nom = {m["nom"]: m for m in modele["mesures"]}
    prefixes = tuple(modele["prefixes_famille"])
    obligatoire = modele["etiquette_obligatoire"]
    vus: set[str] = set()
    anomalies: list[str] = []
    for brut in texte.splitlines():
        ligne = brut.strip()
        if not ligne or ligne.startswith("#"):
            continue
        m = LIGNE.match(ligne)
        if not m:
            anomalies.append(f"ligne illisible : {ligne[:80]}")
            continue
        nom, etiquettes, val = m.group(1), dict(ETIQ.findall(m.group(3) or "")), m.group(4)
        if not nom.startswith(prefixes):
            continue  # hors des familles du modèle : pas de notre ressort
        if nom not in par_nom:
            anomalies.append(f"{nom} : mesure inconnue du modèle")
            continue
        vus.add(nom)
        try:
            v = float(val)
        except ValueError:
            anomalies.append(f"{nom} : valeur illisible « {val} »")
            continue
        if math.isnan(v) or math.isinf(v):
            anomalies.append(f"{nom} : valeur non finie")
            continue
        d = par_nom[nom]
        if v < d["min"] or (d["max"] is not None and v > d["max"]):
            anomalies.append(f"{nom} : {v} hors de la plage [{d['min']}, {d['max']}] {d['unite']}")
        if obligatoire not in etiquettes:
            anomalies.append(f"{nom} : étiquette « {obligatoire} » absente")
        for e in d["etiquettes"]:
            if e not in etiquettes:
                anomalies.append(f"{nom} : étiquette « {e} » absente")
    if complet:
        anomalies += [f"{n} : mesure du modèle absente" for n in par_nom if n not in vus]
    return anomalies


def main() -> int:
    a = argparse.ArgumentParser()
    a.add_argument("--modele", default=__file__.replace("verifier_mesures.py", "modele-mesures.json"))
    a.add_argument("--complet", action="store_true")
    a.add_argument("fichier", nargs="?", default="-")
    o = a.parse_args()
    with open(o.modele, encoding="utf-8") as f:
        modele = json.load(f)
    texte = sys.stdin.read() if o.fichier == "-" else open(o.fichier, encoding="utf-8").read()
    anomalies = verifier(texte, modele, o.complet)
    for x in anomalies:
        print(x)
    return 1 if anomalies else 0


if __name__ == "__main__":
    sys.exit(main())
