#!/usr/bin/env python3
"""OBS-05 : disponibilité mesurée et budget d'erreur par classe de service, sur une fenêtre (30 j pour le rapport
mensuel). Source : la série `up` des sites supervisés (contrôle toutes les 30 s), étiquette `classe`.
OBS-11 : le rapport publie aussi les indicateurs d'autonomie du §3.2 (autonomie.py) ; --json reste la liste des classes,
--json-complet donne {services, autonomie, recoupements}.
Usage : python3 -I rapport_mensuel.py --prometheus URL [--fenetre 30d] [--objectifs fichier.json] [--json | --json-complet]"""
import argparse
import json
import re
import sys
import urllib.parse
import urllib.request
import importlib.util
import os

def autonomie():
    """Charge autonomie.py à côté de ce fichier (le mode isolé -I n'ajoute pas le dossier du script au chemin d'import)."""
    chemin = os.path.join(os.path.dirname(os.path.abspath(__file__)), "autonomie.py")
    spec = importlib.util.spec_from_file_location("autonomie", chemin)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


INTERVALLE_CONTROLE_S = 30  # scrape_interval du job « sites » (prometheus/prometheus.yml)


def secondes(fenetre: str) -> int:
    m = re.fullmatch(r"(\d+)([smhd])", fenetre)
    if not m:
        raise SystemExit(f"fenêtre invalide : {fenetre}")
    return int(m.group(1)) * {"s": 1, "m": 60, "h": 3600, "d": 86400}[m.group(2)]


def requete(base: str, expr: str) -> dict:
    url = f"{base}/api/v1/query?" + urllib.parse.urlencode({"query": expr})
    with urllib.request.urlopen(url, timeout=30) as r:  # noqa: S310 — URL fournie par l'opérateur
        corps = json.load(r)
    if corps.get("status") != "success":
        raise SystemExit(f"requête refusée : {expr}")
    return {s["metric"].get("classe", ""): float(s["value"][1]) for s in corps["data"]["result"]}


def rapport(base: str, fenetre: str, objectifs: dict) -> list[dict]:
    w = secondes(fenetre)
    dispo = requete(base, f'avg by (classe) (avg_over_time(up{{job="sites"}}[{fenetre}]))')
    nb = requete(base, f'max by (classe) (count_over_time(up{{job="sites"}}[{fenetre}]))')
    lignes = []
    for classe, obj in objectifs.items():
        if classe.startswith("_"):
            continue
        if classe not in dispo:
            lignes.append({"classe": classe, "objectif_pct": obj, "mesure": False})
            continue
        indispo_s = (1 - dispo[classe]) * w
        budget_s = (1 - obj / 100) * w
        lignes.append(
            {
                "classe": classe,
                "objectif_pct": obj,
                "mesure": True,
                "disponibilite_pct": round(dispo[classe] * 100, 4),
                "indisponibilite_s": round(indispo_s, 1),
                "budget_s": round(budget_s, 1),
                "budget_consomme_pct": round(100 * indispo_s / budget_s, 1) if budget_s else None,
                "budget_restant_s": round(budget_s - indispo_s, 1),
                "objectif_tenu": dispo[classe] * 100 >= obj,
                # Part de la fenêtre réellement couverte par des contrôles ; < 100 % : mesure partielle.
                "couverture_pct": round(100 * nb.get(classe, 0) * INTERVALLE_CONTROLE_S / w, 1),
            }
        )
    return lignes


def main() -> int:
    a = argparse.ArgumentParser()
    a.add_argument("--prometheus", required=True)
    a.add_argument("--fenetre", default="30d")
    a.add_argument("--objectifs", default=None)
    a.add_argument("--json", action="store_true")
    a.add_argument("--json-complet", action="store_true")
    o = a.parse_args()
    chemin = o.objectifs or __file__.replace("rapport_mensuel.py", "objectifs-classes.json")
    with open(chemin, encoding="utf-8") as f:
        objectifs = json.load(f)
    lignes = rapport(o.prometheus.rstrip("/"), o.fenetre, objectifs)
    if o.json:
        json.dump(lignes, sys.stdout, ensure_ascii=False, indent=1)
        return 0
    base = o.prometheus.rstrip("/")
    aut = autonomie()
    ind = aut.indicateurs(base, o.fenetre)
    rec = aut.recoupements(base)
    if o.json_complet:
        json.dump({"services": lignes, "autonomie": ind, "recoupements": rec}, sys.stdout, ensure_ascii=False, indent=1)
        return 0
    print(f"# Rapport de service — fenêtre {o.fenetre}\n")
    print("| Classe | Objectif | Mesuré | Indisponibilité | Budget | Consommé | Couverture | Tenu |")
    print("|---|---|---|---|---|---|---|---|")
    for l in lignes:
        if not l["mesure"]:
            print(f"| {l['classe']} | {l['objectif_pct']} % | aucune mesure | | | | | non vérifié |")
        else:
            print(
                f"| {l['classe']} | {l['objectif_pct']} % | {l['disponibilite_pct']} % | {l['indisponibilite_s']} s | "
                f"{l['budget_s']} s | {l['budget_consomme_pct']} % | {l['couverture_pct']} % | "
                f"{'oui' if l['objectif_tenu'] else 'NON'} |"
            )
    print(aut.en_markdown(ind, rec, o.fenetre))
    return 0


if __name__ == "__main__":
    sys.exit(main())
