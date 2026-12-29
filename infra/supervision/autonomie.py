"""OBS-11 : indicateurs d'autonomie du TDR §3.2, calculés automatiquement depuis Prometheus (OBS-09, OBS-10, journal d'audit) pour
le rapport mensuel d'OBS-05 (rapport_mensuel.py). Pour chaque axe : valeur, cible, statut et NATURE de la valeur.
Statuts : « atteint » / « non atteint » (valeur mesurée ou estimée comparée à la cible) ; « non démontré » (axes de capacité : la période
observée est plus courte que la cible, ce qui ne prouve pas que la cible est manquée) ; « non mesuré » (aucune série : la source n'existe
pas encore ou ne répond pas). Jamais de zéro par défaut. Une valeur ÉCRITE à la main prouve le chemin de calcul, pas la mesure.
Les cibles sont celles du §3.2 ; les choix de calcul marqués (choix) sont posés ici sans source et à valider par le MOA."""
import json
import math
import re
import time
import urllib.parse
import urllib.request

JOUR = 86400
CIBLES = {
    "reseau_jours": 30,  # §3.2 Réseau : service du réseau local sans Internet ≥ 30 jours
    "energie_heures": 24,  # §3.2 Énergie : ≥ 24 h, cible 48 h
    "energie_heures_cible": 48,
    "humain_heures": 72,  # §3.2 Humain : ≥ 72 h hors pannes multiples
    "reprise_part": 0.95,  # §3.2 Reprise : 95 % des applications en ≤ 30 min, toutes en ≤ 60 min
    "reprise_s": 30 * 60,
    "reprise_max_s": 60 * 60,
    "reconstruction_heures": 24,  # §3.2 Reconstruction : ≤ 24 h
    "releve_min": 2,  # §3.2 Relève : ≥ 2 administrateurs formés
    "economie_comparaison_max_jours": 31,  # §3.2 Économie : comparé chaque mois aux factures
}


def secondes(fenetre: str) -> int:
    m = re.fullmatch(r"(\d+)([smhd])", fenetre)
    if not m:
        raise SystemExit(f"fenêtre invalide : {fenetre}")
    return int(m.group(1)) * {"s": 1, "m": 60, "h": 3600, "d": 86400}[m.group(2)]


def _get(base: str, chemin: str, params: dict) -> dict:
    url = f"{base}{chemin}?" + urllib.parse.urlencode(params)
    with urllib.request.urlopen(url, timeout=60) as r:  # noqa: S310 — URL fournie par l'opérateur
        corps = json.load(r)
    if corps.get("status") != "success":
        raise SystemExit(f"requête refusée : {params.get('query')}")
    return corps["data"]


def valeur(base: str, expr: str) -> float | None:
    """Valeur d'un vecteur à une seule série, ou None s'il n'y a aucune série (jamais 0 par défaut)."""
    res = _get(base, "/api/v1/query", {"query": expr})["result"]
    if not res:
        return None
    v = float(res[0]["value"][1])
    return None if math.isnan(v) else v


def plus_longue_serie(base: str, a: str, b: str, fenetre: int) -> tuple[float, int, int] | None:
    """Plus longue durée CONTINUE (s) où `a == 0` et `b == 1`, échantillonnée au pas retenu ; (durée, pas, échantillons) ou None."""
    pas = max(60, math.ceil(fenetre / 10000))
    fin = int(time.time())
    debut = fin - fenetre
    def serie(expr: str) -> dict[float, float]:
        res = _get(base, "/api/v1/query_range", {"query": expr, "start": debut, "end": fin, "step": pas})["result"]
        # Réponse sans « values » (forme inattendue) : aucune série, jamais 0 par défaut.
        return {float(t): float(v) for t, v in res[0]["values"]} if res and "values" in res[0] else {}
    sa, sb = serie(a), serie(b)
    if not sa or not sb:
        return None
    meilleur = courant = 0
    for t in sorted(sa):
        if sa[t] == 0 and sb.get(t) == 1:
            courant += 1
            meilleur = max(meilleur, courant)
        else:
            courant = 0
    return meilleur * pas, pas, len(sa)


def _ligne(axe: str, indicateur: str, cible: str, **k: object) -> dict:
    return {"axe": axe, "indicateur": indicateur, "cible": cible, **k}


def indicateurs(base: str, fenetre: str = "30d") -> list[dict]:
    w = secondes(fenetre)
    f = fenetre
    lignes: list[dict] = []

    # Réseau : plus longue période où toutes les liaisons d'opérateur sont coupées ET où le réseau local reste en service.
    r = plus_longue_serie(
        base,
        'max(probe_success{job="liaisons-interieur"})',
        "min(reseau_local_disponible)",
        w,
    )
    cible = CIBLES["reseau_jours"]
    if r is None:
        lignes.append(_ligne("Réseau", "Service du réseau local sans Internet", f"≥ {cible} j", statut="non mesuré",
                             note="aucune série de liaison ou de réseau local sur la fenêtre"))
    else:
        jours = r[0] / JOUR
        lignes.append(_ligne("Réseau", "Service du réseau local sans Internet", f"≥ {cible} j", valeur=round(jours, 4), unite="j",
                             nature="mesuré (pas de %d s)" % r[1], statut="atteint" if jours >= cible else "non démontré",
                             note="plus longue période continue sans aucune liaison d'opérateur, réseau local en service ; la preuve de la cible est l'essai TST-44"))

    # Énergie : capacité utile à pleine charge (E-08 : SoH × η × DoD) divisée par la consommation, climatisation comprise.
    cap = valeur(base, f"last_over_time(autonomie:energie_pleine_charge_wh[{f}])")
    moy = valeur(base, f"avg_over_time(autonomie:consommation_watts[{f}])")
    pic = valeur(base, f"max_over_time(avg_over_time(autonomie:consommation_watts[1h])[{f}:1h])")
    if cap is None or pic is None or not pic > 0:
        lignes.append(_ligne("Énergie", "Fonctionnement sans réseau électrique ni soleil, climatisation comprise",
                             "≥ 24 h, cible 48 h", statut="non mesuré", note="capacité des batteries ou consommation absente"))
    else:
        h_pic = cap / pic
        h_moy = cap / moy if moy and moy > 0 else None
        lignes.append(_ligne("Énergie", "Fonctionnement sans réseau électrique ni soleil, climatisation comprise",
                             "≥ 24 h, cible 48 h", valeur=round(h_pic, 2), unite="h", nature="estimé (modèle E-08, pas une décharge réelle)",
                             statut="atteint" if h_pic >= CIBLES["energie_heures"] else "non atteint",
                             cible_48h="atteinte" if h_pic >= CIBLES["energie_heures_cible"] else "non atteinte",
                             valeur_charge_moyenne_h=None if h_moy is None else round(h_moy, 2),
                             note="(choix) valeur retenue = charge moyenne horaire MAXIMALE de la fenêtre ; la durée réelle vient de l'essai de décharge signé (non vérifié)"))

    # Humain : plus longue période sans intervention humaine (action d'une session humaine au journal d'audit).
    h = valeur(base, f"max_over_time((time() - intervention_humaine_derniere_timestamp_secondes)[{f}:5m])")
    cible = CIBLES["humain_heures"]
    if h is None:
        lignes.append(_ligne("Humain", "Fonctionnement sans intervention humaine", f"≥ {cible} h", statut="non mesuré",
                             note="aucune série intervention_humaine_derniere_timestamp_secondes"))
    else:
        lignes.append(_ligne("Humain", "Fonctionnement sans intervention humaine", f"≥ {cible} h", valeur=round(h / 3600, 2), unite="h",
                             nature="mesuré (journal d'audit, pas de 5 min)", statut="atteint" if h / 3600 >= cible else "non démontré",
                             note="les pannes multiples ne sont PAS exclues automatiquement ; l'essai de 72 h réelles est TST-38"))

    # Reprise : durée de remise en service de chaque application après coupure totale (chronomètre d'AUT-07).
    tot = valeur(base, f"count(last_over_time(reprise_application_duree_secondes[{f}]))")
    if not tot:
        lignes.append(_ligne("Reprise", "Redémarrage complet après coupure totale", "95 % ≤ 30 min, toutes ≤ 60 min",
                             statut="non mesuré", note="source (AUT-07, TST-32) non branchée"))
    else:
        ok = valeur(base, f"count(last_over_time(reprise_application_duree_secondes[{f}]) <= {CIBLES['reprise_s']})") or 0.0
        mx = valeur(base, f"max(last_over_time(reprise_application_duree_secondes[{f}]))") or 0.0
        part = ok / tot
        lignes.append(_ligne("Reprise", "Redémarrage complet après coupure totale", "95 % ≤ 30 min, toutes ≤ 60 min",
                             valeur=round(part * 100, 1), unite="% en ≤ 30 min", maximum_s=round(mx, 1), nature="mesuré (dernière reprise)",
                             statut="atteint" if part >= CIBLES["reprise_part"] and mx <= CIBLES["reprise_max_s"] else "non atteint"))

    # Reconstruction.
    d = valeur(base, f"last_over_time(reconstruction_duree_secondes[{f}])")
    if d is None:
        lignes.append(_ligne("Reconstruction", "Région reconstruite sur machines vierges, sans Internet", "≤ 24 h", statut="non mesuré",
                             note="source (TST-33) non branchée"))
    else:
        lignes.append(_ligne("Reconstruction", "Région reconstruite sur machines vierges, sans Internet", "≤ 24 h", valeur=round(d / 3600, 2),
                             unite="h", nature="mesuré (dernier essai)", statut="atteint" if d / 3600 <= CIBLES["reconstruction_heures"] else "non atteint"))

    # Relève.
    n = valeur(base, f"last_over_time(releve_administrateurs_formes[{f}])")
    if n is None:
        lignes.append(_ligne("Relève", "Administrateurs formés aux procédures critiques", "≥ 2", statut="non mesuré",
                             note="registre des formations (TST-48) non branché"))
    else:
        lignes.append(_ligne("Relève", "Administrateurs formés aux procédures critiques", "≥ 2", valeur=int(n), unite="administrateurs",
                             nature="déclaré (registre)", statut="atteint" if n >= CIBLES["releve_min"] else "non atteint"))

    # Économie : modèle publié, comparé chaque mois aux factures, seuil de rentabilité calculé.
    pub = valeur(base, f"last_over_time(economie_modele_couts_publie[{f}])")
    comp = valeur(base, f"last_over_time(economie_comparaison_factures_timestamp_secondes[{f}])")
    seuil = valeur(base, f"last_over_time(economie_seuil_rentabilite_calcule[{f}])")
    if pub is None and comp is None and seuil is None:
        lignes.append(_ligne("Économie", "Modèle de coûts publié, comparé chaque mois aux factures, seuil calculé", "Oui", statut="non mesuré",
                             note="source (TST-47, FIN) non branchée"))
    else:
        recent = comp is not None and time.time() - comp <= CIBLES["economie_comparaison_max_jours"] * JOUR
        oui = pub == 1 and recent and seuil == 1
        lignes.append(_ligne("Économie", "Modèle de coûts publié, comparé chaque mois aux factures, seuil calculé", "Oui",
                             valeur="oui" if oui else "non", nature="déclaré", statut="atteint" if oui else "non atteint"))
    return lignes


def recoupements(base: str) -> list[dict]:
    """Écart de chaque mesure avec son instrument indépendant (règles regles-autonomie/autonomie.yml) ; tolérances du modèle."""
    chemin = __file__.replace("autonomie.py", "autonomie/modele-mesures.json")
    with open(chemin, encoding="utf-8") as fh:
        modele = json.load(fh)
    sorties = []
    for r in modele["recoupements"]:
        res = _get(base, "/api/v1/query", {"query": f"recoupement:ecart:{r['grandeur']}"})["result"]
        if not res:
            sorties.append({"grandeur": r["grandeur"], "statut": "non mesuré", "tolerance": r["tolerance"], "unite": r["unite"]})
            continue
        pire = max(float(x["value"][1]) for x in res)
        sorties.append({"grandeur": r["grandeur"], "ecart_max": round(pire, 4), "tolerance": r["tolerance"], "unite": r["unite"],
                        "mode": r["mode"], "statut": "concordant" if pire <= r["tolerance"] else "DIVERGENT"})
    return sorties


def en_markdown(lignes: list[dict], rec: list[dict], fenetre: str) -> str:
    sortie = [f"\n# Indicateurs d'autonomie (TDR §3.2) — fenêtre {fenetre}\n",
              "| Axe | Indicateur | Cible | Valeur | Nature | Statut |", "|---|---|---|---|---|---|"]
    for x in lignes:
        v = "" if "valeur" not in x else f"{x['valeur']} {x.get('unite', '')}".strip()
        sortie.append(f"| {x['axe']} | {x['indicateur']} | {x['cible']} | {v} | {x.get('nature', '')} | {x['statut']} |")
    sortie += ["", "Recoupement des mesures avec un instrument indépendant :", "", "| Grandeur | Écart maximal | Tolérance | Statut |", "|---|---|---|---|"]
    for x in rec:
        sortie.append(f"| {x['grandeur']} | {x.get('ecart_max', '')} | {x['tolerance']} {x['unite']} | {x['statut']} |")
    sortie.append("\nUne valeur « non mesuré » n'a pas de source branchée : elle n'est ni atteinte ni manquée.")
    return "\n".join(sortie)
