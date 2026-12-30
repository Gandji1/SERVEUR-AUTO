#!/usr/bin/env python3
"""Validation et lecture de l'inventaire d'installation (infra/installation/inventaire.schema.json).

Usage (python3 -I) :
  inventaire.py valider  <inventaire> <schema>
  inventaire.py exporter <inventaire> <schema> <machine>   → affectations shell (INV_*) sur la sortie standard
  inventaire.py partition <inventaire> <schema> <machine> <local|blocs>   → point de montage déclaré pour la machine

Dépendances : bibliothèque standard ; PyYAML (python3-yaml, présent avec cloud-init sur Ubuntu) seulement pour un
inventaire .yaml ; un inventaire .json n'en a pas besoin. Le validateur applique le sous-ensemble de JSON Schema
utilisé par le schéma (type, required, properties, additionalProperties, enum, pattern, minItems, uniqueItems,
items, minimum, maximum) ; tests/infra/installation.test.ts le recoupe avec la bibliothèque jsonschema.
Code de sortie 3 : inventaire invalide (messages sur l'erreur standard, un par défaut).
"""

import ipaddress
import json
import os
import re
import shlex
import sys

ROLES_ORDRE = [
    "socle",
    "dhcp",
    "registre-images",
    "pki",
    "site-sauvegarde",
    "serveur-controle",
    "noeud-travail",
    "gvisor",
    "falco",
    "dns",
    "passerelle",
    "identite",
    "stockage-blocs",
    "stockage-objets",
    "noeud-stockage-android",
    "bases-postgres",
    "bases-mariadb",
    "admission",
    "antivirus",
    "constructeur",
    "plateforme",
    "proxy-sortie",
    "supervision",
    "noeud-stockage-poste-linux",
    "noeud-stockage-poste-windows",
    "noeud-stockage-poste-macos",
]
# Rôles de la grappe (une seule machine par région, depuis un serveur de contrôle) → genre de données qu'ils posent.
ROLES_GRAPPE = {
    "stockage-blocs": "blocs",
    "stockage-objets": "objets",
    "bases-postgres": "postgres",
    "bases-mariadb": "mariadb",
    "admission": None,
    "constructeur": None,
    "proxy-sortie": None,
}
# Nombre de répliques exigé par le TDR (§6.4 : une seule couche de réplication, trois copies ; DAT-01, DAT-06, DAT-09).
# Champ du bloc « donnees » qui le porte, et exigence citée dans les messages.
REPLIQUES_TDR = 3
CHAMP_REPLIQUES = {"objets": "repliques", "blocs": "repliques", "postgres": "instances", "mariadb": "membres"}
EXIGENCE = {"objets": "DAT-09", "blocs": "TDR §6.4", "postgres": "DAT-01 et DAT-03", "mariadb": "DAT-06"}
# Instances applicatives minimales par classe de service (TDR §8.5) → machines de travail distinctes (CLU-09).
INSTANCES_CLASSE = {"bronze": 1, "argent": 2, "or": 3}
ALERTES = []
# Nœud de stockage Android (INV-06 : un nœud de la couche d'objets Garage, pas un nouveau type de stockage) : seule la carte
# mémoire reçoit les données ; les volumes internes de l'appareil (« emulated », « self ») sont refusés.
CARTES_INTERNES = ("/storage/emulated", "/storage/self")
# Nœuds de stockage sur POSTES d'administrateurs (Linux, Windows par WSL2, macOS) : même règle (INV-06, DAT-09). Le dossier de données ne
# peut être ni une racine ni un dossier du système ; sous Windows, le disque est une lettre (D:/Souverain, barres obliques).
ROLES_POSTE = {
    "noeud-stockage-poste-linux": "linux",
    "noeud-stockage-poste-windows": "windows",
    "noeud-stockage-poste-macos": "macos",
}
DOSSIERS_SYSTEME_EXACTS = ("/", "/home", "/var", "/tmp", "/mnt", "/media", "/opt", "/srv", "/Users", "/Volumes", "/Applications")
DOSSIERS_SYSTEME_ARBRES = (
    "/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/proc", "/root", "/run", "/sbin", "/sys", "/usr",
    "/System", "/Library", "/private/etc", "/private/var/db",
)
DOSSIERS_WINDOWS_ARBRES = ("/Windows", "/Program Files", "/ProgramData", "/System Volume Information", "/$Recycle.Bin")


def charger(chemin):
    with open(chemin, encoding="utf-8") as f:
        texte = f.read()
    if chemin.endswith(".json"):
        return json.loads(texte)
    try:
        import yaml
    except ImportError:
        raise SystemExit("PyYAML absent (paquet python3-yaml) : installer le paquet ou fournir l'inventaire en JSON")
    return yaml.safe_load(texte)


def _type_ok(valeur, t):
    if t == "object":
        return isinstance(valeur, dict)
    if t == "array":
        return isinstance(valeur, list)
    if t == "string":
        return isinstance(valeur, str)
    if t == "integer":
        return isinstance(valeur, int) and not isinstance(valeur, bool)
    if t == "boolean":
        return isinstance(valeur, bool)
    return False


def valider_schema(valeur, schema, chemin, erreurs):
    t = schema.get("type")
    if t and not _type_ok(valeur, t):
        erreurs.append(f"{chemin} : type {t} attendu")
        return
    if "enum" in schema and valeur not in schema["enum"]:
        erreurs.append(f"{chemin} : valeur « {valeur} » hors de {schema['enum']}")
    if isinstance(valeur, str) and "pattern" in schema and not re.search(schema["pattern"], valeur):
        erreurs.append(f"{chemin} : « {valeur} » ne respecte pas le format attendu")
    if isinstance(valeur, int) and not isinstance(valeur, bool):
        if "minimum" in schema and valeur < schema["minimum"]:
            erreurs.append(f"{chemin} : {valeur} < {schema['minimum']}")
        if "maximum" in schema and valeur > schema["maximum"]:
            erreurs.append(f"{chemin} : {valeur} > {schema['maximum']}")
    if isinstance(valeur, dict):
        for r in schema.get("required", []):
            if r not in valeur:
                erreurs.append(f"{chemin} : propriété « {r} » obligatoire")
        props = schema.get("properties", {})
        for k, v in valeur.items():
            if k in props:
                valider_schema(v, props[k], f"{chemin}.{k}", erreurs)
            elif schema.get("additionalProperties") is False:
                erreurs.append(f"{chemin} : propriété « {k} » inconnue")
    if isinstance(valeur, list):
        if "minItems" in schema and len(valeur) < schema["minItems"]:
            erreurs.append(f"{chemin} : au moins {schema['minItems']} élément(s)")
        if schema.get("uniqueItems") and len({json.dumps(x, sort_keys=True) for x in valeur}) != len(valeur):
            erreurs.append(f"{chemin} : éléments en double")
        if "items" in schema:
            for i, x in enumerate(valeur):
                valider_schema(x, schema["items"], f"{chemin}[{i}]", erreurs)


def _ip(valeur, chemin, erreurs, reseau=False):
    try:
        if reseau:
            ipaddress.IPv4Network(valeur, strict=False)
        else:
            ipaddress.IPv4Address(valeur)
    except ValueError:
        erreurs.append(f"{chemin} : adresse IPv4 invalide « {valeur} »")


def valider_semantique(inv, erreurs):
    machines = inv["machines"]
    noms = [m["nom"] for m in machines]
    adresses = [m["adresse"] for m in machines]
    for liste, quoi in ((noms, "nom"), (adresses, "adresse")):
        for x in sorted({x for x in liste if liste.count(x) > 1}):
            erreurs.append(f"machines : {quoi} « {x} » en double")
    _ip(inv["api_virtuelle"].split("/")[0], "api_virtuelle", erreurs)
    if int(inv["api_virtuelle"].split("/")[1]) > 32:
        erreurs.append("api_virtuelle : longueur de préfixe > 32")
    if inv["api_virtuelle"].split("/")[0] in adresses:
        erreurs.append("api_virtuelle : l'adresse virtuelle ne peut pas être celle d'une machine")
    controles = [m for m in machines if "serveur-controle" in m["roles"]]
    # SOUVERAIN_INVENTAIRE_REDUIT=1 : fiche d'UNE machine qui rejoint une grille en service (./installer joindre) ; le plan de
    # contrôle est celui de la grille, pas de l'inventaire. Aucune autre règle n'est assouplie.
    reduit = os.environ.get("SOUVERAIN_INVENTAIRE_REDUIT") == "1"
    if not reduit and len(controles) == 0 and any(set(m["roles"]) & {"noeud-travail", "plateforme"} for m in machines):
        erreurs.append("serveur-controle : aucun serveur de contrôle alors qu'un nœud ou la plateforme en dépend")
    if len(controles) == 2 or (len(controles) > 3 and len(controles) % 2 == 0):
        erreurs.append(
            f"serveur-controle : {len(controles)} serveurs ; un nombre impair est exigé (1 en laboratoire, 3 ou 5 en production, TDR §7.1)"
        )
    for i, m in enumerate(machines):
        p = f"machines[{i}] ({m['nom']})"
        _ip(m["adresse"], f"{p}.adresse", erreurs)
        roles = set(m["roles"])
        if "socle" in roles:
            if "socle" not in m:
                erreurs.append(f"{p} : le rôle socle exige le bloc « socle » (adresse du socle jumeau)")
            else:
                _ip(m["socle"]["pair"], f"{p}.socle.pair", erreurs)
        if "noeud-travail" in roles:
            if "noeud" not in m:
                erreurs.append(f"{p} : le rôle noeud-travail exige le bloc « noeud » (identifiant d'inscription)")
            if "serveur-controle" in roles:
                erreurs.append(f"{p} : serveur-controle et noeud-travail s'excluent sur une même machine")
        if "dns" in roles:
            d = m.get("dns")
            if d is None:
                erreurs.append(f"{p} : le rôle dns exige le bloc « dns »")
            else:
                _ip(d["adresse_autorite"], f"{p}.dns.adresse_autorite", erreurs)
                _ip(d["reseau_administration"], f"{p}.dns.reseau_administration", erreurs, reseau=True)
                if d["fonction"] == "primaire" and not d.get("secondaires"):
                    erreurs.append(f"{p}.dns : un primaire exige la liste « secondaires » à notifier")
                if d["fonction"] == "secondaire" and "primaire" not in d:
                    erreurs.append(f"{p}.dns : un secondaire exige l'adresse « primaire »")
                if d["fonction"] == "primaire" and "frontal" in d:
                    erreurs.append(f"{p}.dns : le primaire est masqué, il ne porte pas de frontal")
                f = d.get("frontal")
                if f is not None:
                    _ip(f["adresse"], f"{p}.dns.frontal.adresse", erreurs)
                    if f["adresse"] == d["adresse_autorite"]:
                        erreurs.append(f"{p}.dns : le frontal et PowerDNS ne partagent pas la même adresse (deux adresses distinctes)")
                    for r in f["reseaux_locaux"]:
                        _ip(r, f"{p}.dns.frontal.reseaux_locaux", erreurs, reseau=True)
        if "passerelle" in roles:
            g = m.get("passerelle")
            if g is None:
                erreurs.append(f"{p} : le rôle passerelle exige le bloc « passerelle » (image construite et signée par la chaîne T2-06)")
        if "identite" in roles and "identite" not in m:
            erreurs.append(f"{p} : le rôle identite exige le bloc « identite »")
        if "plateforme" in roles:
            pf = m.get("plateforme")
            if "serveur-controle" not in roles:
                erreurs.append(f"{p} : le rôle plateforme s'installe depuis un serveur de contrôle (kubectl)")
            if pf is None:
                erreurs.append(f"{p} : le rôle plateforme exige le bloc « plateforme »")
    primaires = [m for m in machines if "dns" in m["roles"] and m.get("dns", {}).get("fonction") == "primaire"]
    secondaires = [m for m in machines if "dns" in m["roles"] and m.get("dns", {}).get("fonction") == "secondaire"]
    if any("dns" in m["roles"] for m in machines):
        if len(primaires) != 1:
            erreurs.append(f"dns : exactement un primaire masqué est exigé (trouvé {len(primaires)})")
        if not secondaires:
            erreurs.append("dns : au moins un secondaire est exigé")
        if primaires:
            adr_sec = {m["dns"]["adresse_autorite"] for m in secondaires}
            for a in primaires[0]["dns"].get("secondaires", []):
                if a not in adr_sec:
                    erreurs.append(f"dns : le primaire notifie {a}, qui n'est l'adresse d'aucun secondaire de l'inventaire")
            for m in secondaires:
                if m["dns"].get("primaire") != primaires[0]["dns"]["adresse_autorite"]:
                    erreurs.append(f"{m['nom']}.dns.primaire : doit être l'adresse du primaire ({primaires[0]['dns']['adresse_autorite']})")
    plateformes = [m for m in machines if "plateforme" in m["roles"]]
    if len(plateformes) > 1:
        erreurs.append("plateforme : le rôle est attribué à une seule machine par région")
    valider_socle(inv, erreurs)
    valider_complements(inv, erreurs)
    valider_donnees(inv, erreurs)
    valider_android(inv, erreurs)
    valider_acces_admin(inv, erreurs)
    valider_portail_clients(inv, erreurs)
    valider_postes(inv, erreurs)
    sources = inv.get("sources", {})
    if "k3s_sha256" in sources and "binaires" not in sources and "dossier_local" not in sources:
        pass  # la somme déclarée est recoupée avec la publication, source par défaut comprise


# Plages dans lesquelles doit tenir tout réseau d'administration (même liste que apps/api/src/domaine/passerelles.ts).
PLAGES_ADMIN_PRIVEES = [ipaddress.ip_network(x) for x in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7")]


def valider_acces_admin(inv, erreurs):
    # Facultatif : absent = aucune exposition du panneau (INF-05, SEC-01). Présent : réseau privé déclaré, jamais public.
    a = inv.get("acces_admin")
    if a is None:
        return
    reseau = None
    try:
        reseau = ipaddress.ip_network(a["reseau"], strict=True)
    except ValueError:
        erreurs.append(f"acces_admin.reseau : CIDR invalide « {a['reseau']} » (adresse, longueur de préfixe, bits hors préfixe nuls)")
    if reseau is not None:
        if reseau.prefixlen == 0:
            erreurs.append(f"acces_admin.reseau : « {a['reseau']} » refusé : il admettrait tout le monde (le panneau n'est jamais public)")
        elif not any(reseau.version == p.version and reseau.subnet_of(p) for p in PLAGES_ADMIN_PRIVEES):
            erreurs.append(
                f"acces_admin.reseau : « {a['reseau']} » refusé : réseau public ou trop large (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 ou fc00::/7 exigés)"
            )
    hote = a["hote"]
    if not hote.endswith("." + inv["domaine"]):
        erreurs.append(f"acces_admin.hote : « {hote} » doit se trouver sous le domaine déclaré « {inv['domaine']} » (par exemple admin.{inv['domaine']})")
    machines = inv["machines"]
    if not any("passerelle" in m["roles"] for m in machines):
        erreurs.append("acces_admin : aucune machine n'a le rôle passerelle : rien ne servirait l'hôte d'administration")
    if not any("plateforme" in m["roles"] for m in machines):
        erreurs.append("acces_admin : aucune machine n'a le rôle plateforme : il n'y a pas de panneau à servir")


def valider_portail_clients(inv, erreurs):
    # D32 (décision de l'utilisateur, à signer). Facultatif : absent = aucune exposition du portail des clients. Présent : un hôte PUBLIC
    # sous le domaine déclaré ; la passerelle ne sert sur cet hôte que le portail et ses routes d'API (jamais la console ni la
    # plateforme), sans liste blanche de sources ; les comptes viennent du realm « locataires » de Keycloak (rôle identite).
    p = inv.get("portail_clients")
    if p is None:
        return
    hote = p["hote"]
    if not hote.endswith("." + inv["domaine"]):
        erreurs.append(f"portail_clients.hote : « {hote} » doit se trouver sous le domaine déclaré « {inv['domaine']} » (par exemple portail.{inv['domaine']})")
    aa = inv.get("acces_admin")
    if aa is not None and aa["hote"] == hote:
        erreurs.append("portail_clients.hote : le même hôte que acces_admin.hote (le portail public ne sert jamais le panneau d'administration)")
    machines = inv["machines"]
    for role, raison in (
        ("passerelle", "rien ne servirait le lien public"),
        ("plateforme", "il n'y a pas de portail ni d'API à servir"),
        ("identite", "les clients n'auraient aucun fournisseur d'identité (realm locataires)"),
    ):
        if not any(role in m["roles"] for m in machines):
            erreurs.append(f"portail_clients : aucune machine n'a le rôle {role} : {raison}")


def _quorum(n):
    return n // 2 + 1


def valider_socle(inv, erreurs):
    """DHCP (Kea) et registre d'images (Zot) : portés par les machines du socle (AUT-01), plages disjointes."""
    machines = inv["machines"]
    pools = {}
    for i, m in enumerate(machines):
        p = f"machines[{i}] ({m['nom']})"
        roles = set(m["roles"])
        if "dhcp" in roles:
            if "socle" not in roles:
                erreurs.append(f"{p} : le rôle dhcp s'installe sur une machine du socle (AUT-01, INF-12)")
            d = m.get("dhcp")
            if d is None:
                erreurs.append(f"{p} : le rôle dhcp exige le bloc « dhcp » (plan d'adressage, INF-17 : à fixer par le MOA)")
                continue
            try:
                reseau = ipaddress.IPv4Network(d["reseau"], strict=False)
                debut = ipaddress.IPv4Address(d["plage_debut"])
                fin = ipaddress.IPv4Address(d["plage_fin"])
                routeur = ipaddress.IPv4Address(d["routeur"])
            except ValueError as e:
                erreurs.append(f"{p}.dhcp : adresse ou réseau invalide ({e})")
                continue
            if debut > fin:
                erreurs.append(f"{p}.dhcp : la plage commence après sa fin ({debut} > {fin})")
            if debut not in reseau or fin not in reseau:
                erreurs.append(f"{p}.dhcp : la plage {debut} - {fin} sort du réseau {reseau}")
            if routeur not in reseau:
                erreurs.append(f"{p}.dhcp : le routeur {routeur} n'est pas dans le réseau {reseau}")
            ip_machine = ipaddress.IPv4Address(m["adresse"]) if _ip_ok(m["adresse"]) else None
            if ip_machine is not None and debut <= ip_machine <= fin:
                erreurs.append(f"{p}.dhcp : l'adresse de la machine ({ip_machine}) est dans la plage distribuée")
            for autre, (r2, d2, f2) in pools.items():
                if r2 == reseau and not (fin < d2 or debut > f2):
                    erreurs.append(
                        f"{p}.dhcp : la plage {debut} - {fin} chevauche celle de {autre} ({d2} - {f2}) : deux serveurs "
                        "d'un même réseau distribuent des plages DISJOINTES (sinon deux machines reçoivent la même adresse)"
                    )
            pools[m["nom"]] = (reseau, debut, fin)
        if "registre-images" in roles:
            if "socle" not in roles:
                erreurs.append(f"{p} : le rôle registre-images s'installe sur une machine du socle (AUT-01, OBS-07)")
            r = m.get("registre")
            if r is None:
                erreurs.append(f"{p} : le rôle registre-images exige le bloc « registre » (amorçage de l'image de Zot)")
            elif r["amorcage"] == "archive" and not ("archive" in r and "archive_sha256" in r):
                erreurs.append(f"{p}.registre : l'amorçage par archive exige « archive » et « archive_sha256 »")


def valider_complements(inv, erreurs):
    """Rôles complémentaires : supervision, pki, site-sauvegarde, antivirus, proxy-sortie, gvisor, falco."""
    for i, m in enumerate(inv["machines"]):
        p = f"machines[{i}] ({m['nom']})"
        roles = set(m["roles"])
        if "supervision" in roles and "supervision" not in m:
            erreurs.append(f"{p} : le rôle supervision exige le bloc « supervision » (passerelle SMS d'alerte hors bande, OBS-02)")
        if "pki" in roles and "pki" not in m:
            erreurs.append(f"{p} : le rôle pki exige le bloc « pki » (nom d'hôte de l'autorité de la région)")
        if "site-sauvegarde" in roles:
            if "site_sauvegarde" not in m:
                erreurs.append(f"{p} : le rôle site-sauvegarde exige le bloc « site_sauvegarde » (jeux de données ZFS, dossier de Garage)")
            if roles & {"serveur-controle", "noeud-travail"}:
                erreurs.append(
                    f"{p} : le site de sauvegarde est HORS GRAPPE (TDR §6.1, E-25 §8) : il ne porte ni serveur-controle ni noeud-travail"
                )
        if "gvisor" in roles and not roles & {"noeud-travail", "serveur-controle"}:
            erreurs.append(f"{p} : le rôle gvisor s'installe sur une machine de la grappe (noeud-travail ou serveur-controle, APP-14)")
        if "proxy-sortie" in roles and "plateforme" not in roles:
            erreurs.append(
                f"{p} : le rôle proxy-sortie s'installe depuis la machine qui porte plateforme (l'image du réconciliateur est celle de l'API)"
            )
        for bloc in ("supervision", "pki", "site_sauvegarde"):
            role = bloc.replace("_", "-")
            if bloc in m and role not in roles:
                erreurs.append(f"{p} : le bloc « {bloc} » exige le rôle {role}")
        if "antivirus" in m and "antivirus" not in roles:
            erreurs.append(f"{p} : le bloc « antivirus » exige le rôle antivirus")
        sauv = m.get("site_sauvegarde")
        if sauv is not None and "ecoute" in sauv:
            _ip(sauv["ecoute"], f"{p}.site_sauvegarde.ecoute", erreurs)
        av = m.get("antivirus")
        if av is not None and "ecoute" in av:
            _ip(av["ecoute"], f"{p}.antivirus.ecoute", erreurs)
    pki = [m for m in inv["machines"] if "pki" in m["roles"]]
    if len(pki) > 1:
        erreurs.append(f"pki : une seule autorité intermédiaire par région dans l'inventaire (trouvé {len(pki)}) ; le second socle la reçoit par la procédure de E-06")
    sup = [m for m in inv["machines"] if "supervision" in m["roles"]]
    if len(sup) > 1:
        erreurs.append(f"supervision : le rôle est attribué à une seule machine par région (trouvé {len(sup)})")


def _ip_ok(valeur):
    try:
        ipaddress.IPv4Address(valeur)
        return True
    except ValueError:
        return False


def valider_donnees(inv, erreurs):
    """Placement multi-machines des données (TDR §6.4, §7.1, §7.3 CLU-09, §8.1, §8.2, DAT-09) : refuse un inventaire qui
    met toutes les répliques sur une machine, qui descend sous le quorum, ou qui promet une classe de service que les
    machines ne peuvent pas porter. Les cas tolérés mais fragiles (zone unique, aucune machine de réserve) deviennent
    des alertes (ALERTES), jamais un silence."""
    machines = inv["machines"]
    cfg = inv.get("donnees", {})
    for r in ROLES_GRAPPE:
        porteurs = [m for m in machines if r in m["roles"]]
        if len(porteurs) > 1:
            erreurs.append(f"{r} : le rôle est attribué à une seule machine par région (trouvé {len(porteurs)})")
        for m in porteurs:
            if "serveur-controle" not in m["roles"]:
                erreurs.append(f"machine {m['nom']} : le rôle {r} s'installe depuis un serveur de contrôle (kubectl)")
    for i, m in enumerate(machines):
        d = m.get("donnees")
        if d is None:
            continue
        if not set(m["roles"]) & {"noeud-travail", "serveur-controle"}:
            erreurs.append(
                f"machines[{i}] ({m['nom']}).donnees : une machine ne porte des répliques que si elle est membre de la grappe "
                "(rôle noeud-travail ou serveur-controle)"
            )
        p = d.get("partitions", {})
        if "local" in p and "blocs" in p and p["local"].rstrip("/") == p["blocs"].rstrip("/"):
            erreurs.append(
                f"machines[{i}] ({m['nom']}).donnees.partitions : « local » et « blocs » désignent le même chemin ; "
                "deux usages de stockage tiennent sur deux partitions distinctes (DAT-15 : les bases ne vivent pas sous Longhorn)"
            )
        if "blocs" in d["porte"] and "blocs" not in p:
            erreurs.append(f"machines[{i}] ({m['nom']}).donnees : porter des volumes Longhorn exige partitions.blocs")
    for role, genre in ROLES_GRAPPE.items():
        if genre is None or not any(role in m["roles"] for m in machines):
            continue
        c = cfg.get(genre)
        if c is None:
            erreurs.append(f"donnees.{genre} : obligatoire quand une machine a le rôle {role}")
            continue
        n = c[CHAMP_REPLIQUES[genre]]
        champ = f"donnees.{genre}.{CHAMP_REPLIQUES[genre]}"
        if n < REPLIQUES_TDR:
            erreurs.append(
                f"{champ} : {n} est sous le quorum exigé ({EXIGENCE[genre]} : {REPLIQUES_TDR} répliques, quorum {_quorum(REPLIQUES_TDR)}) ; "
                "une panne ferait perdre des écritures confirmées (INV-04)"
            )
            continue
        if n != REPLIQUES_TDR:
            erreurs.append(f"{champ} : {n} répliques ; le TDR en exige {REPLIQUES_TDR} ({EXIGENCE[genre]}, §6.4) et un nombre pair n'ajoute aucune tolérance")
            continue
        porteurs = [m for m in machines if genre in m.get("donnees", {}).get("porte", [])]
        if len(porteurs) == 1:
            erreurs.append(
                f"placement {genre} : les {n} répliques seraient toutes sur la machine « {porteurs[0]['nom']} » ; "
                "la perte de cette machine perd les données (CLU-09 : une réplique par machine distincte)"
            )
        elif len(porteurs) < n:
            erreurs.append(
                f"placement {genre} : {len(porteurs)} machine(s) porteuse(s) pour {n} répliques ; "
                f"il en faut {n} DISTINCTES au moins (CLU-09), sinon une panne passe sous le quorum de {_quorum(n)}"
            )
        else:
            zones = sorted({m["donnees"]["zone"] for m in porteurs})
            if genre == "objets" and len(zones) < 3:
                erreurs.append(
                    f"placement objets : {len(zones)} zone(s) physique(s) ({', '.join(zones)}) ; Garage exige trois zones au minimum (DAT-09)"
                )
            elif len(zones) < n:
                ALERTES.append(
                    f"placement {genre} : {len(zones)} zone(s) pour {n} répliques ; la perte d'une zone entière peut faire "
                    f"passer sous le quorum de {_quorum(n)} (CLU-09 : des zones distinctes lorsqu'elles existent)"
                )
            if len(porteurs) == n and genre in ("objets", "blocs"):
                ALERTES.append(
                    f"placement {genre} : aucune machine de réserve ({n} porteuses pour {n} répliques) ; la reconstruction après une perte "
                    f"attend le remplacement de la machine (TDR §8.4 : n ≥ R+1 = {n + 1}, §7.1 : sto ≥ 4)"
                )
    classes = cfg.get("classes", [])
    travail = [m for m in machines if "noeud-travail" in m["roles"]]
    for classe in classes:
        besoin = INSTANCES_CLASSE[classe]
        if len(travail) < besoin:
            erreurs.append(
                f"donnees.classes : la classe {classe} exige {besoin} instance(s) applicative(s) sur des machines distinctes (TDR §8.5, CLU-09) "
                f"mais l'inventaire compte {len(travail)} nœud(s) de travail"
            )
    if "or" in classes:
        if not any("bases-postgres" in m["roles"] for m in machines):
            erreurs.append("donnees.classes : la classe or exige une base dédiée (TDR §8.5, DAT-02) : le rôle bases-postgres est absent")
    for classe in classes:
        if classe in ("argent", "or") and not any("stockage-objets" in m["roles"] for m in machines):
            erreurs.append(
                f"donnees.classes : la classe {classe} range ses fichiers dans l'objet (DAT-16) : le rôle stockage-objets est absent"
            )


def valider_android(inv, erreurs):
    """Nœuds de stockage Android (rôle noeud-stockage-android, ADR-07, INV-06). Un Android REJOINT la grappe d'objets Garage
    existante : il ne porte ni k3s ni PostgreSQL, ne remplace aucune des trois répliques exigées sur des serveurs en trois
    zones (DAT-09, CLU-09) et ne peut pas être majoritaire. Les données vont sur la carte mémoire, jamais sur le stockage
    interne de l'appareil."""
    machines = inv["machines"]
    androids = [m for m in machines if "noeud-stockage-android" in m["roles"]]
    for i, m in enumerate(machines):
        p = f"machines[{i}] ({m['nom']})"
        if "android" in m and "noeud-stockage-android" not in m["roles"]:
            erreurs.append(f"{p} : le bloc « android » exige le rôle noeud-stockage-android")
    if not androids:
        return
    serveurs = [m for m in machines if "objets" in m.get("donnees", {}).get("porte", [])]
    if not any("stockage-objets" in m["roles"] for m in machines) or "objets" not in inv.get("donnees", {}):
        erreurs.append(
            "noeud-stockage-android : aucune grappe d'objets à rejoindre (le rôle stockage-objets et donnees.objets sont obligatoires) ; "
            "un Android n'est pas un nouveau type de stockage (INV-06)"
        )
    for m in androids:
        i = machines.index(m)
        p = f"machines[{i}] ({m['nom']})"
        if "android" not in m:
            erreurs.append(f"{p} : le rôle noeud-stockage-android exige le bloc « android » (carte, capacite, zone)")
            continue
        autres = [r for r in m["roles"] if r != "noeud-stockage-android"]
        if autres:
            erreurs.append(
                f"{p} : un Android ne porte que le rôle noeud-stockage-android (ni k3s ni base de données : {', '.join(autres)})"
            )
        if "donnees" in m:
            erreurs.append(f"{p} : un Android n'a pas de bloc « donnees » (il ne porte aucune des trois répliques de la grappe)")
        carte = m["android"]["carte"]
        if any(carte == c or carte.startswith(c + "/") for c in CARTES_INTERNES) or ".." in carte.split("/"):
            erreurs.append(f"{p}.android.carte : « {carte} » n'est pas une carte mémoire (stockage interne de l'appareil ou chemin relatif refusé)")
        a = m["android"]
        if "grappe" in a and a["grappe"].split("@", 1)[1].rsplit(":", 1)[0] == m["adresse"]:
            erreurs.append(f"{p}.android.grappe : l'adresse d'un pair de la grappe ne peut pas être celle de l'appareil lui-même")
    if len(androids) > len(serveurs):
        erreurs.append(
            f"noeud-stockage-android : {len(androids)} Android pour {len(serveurs)} serveur(s) porteur(s) d'objets ; "
            "les Android ne doivent jamais être majoritaires (un Android n'est pas un serveur)"
        )
    zones_serveurs = {m["donnees"]["zone"] for m in serveurs}
    zones_android = {m["android"]["zone"] for m in androids if "android" in m}
    for z in sorted(zones_android - zones_serveurs):
        ALERTES.append(
            f"placement objets : la zone « {z} » n'est portée que par des Android (zone fragile : batterie, carte retirable) ; "
            "elle ne compte pas dans les trois zones de serveurs exigées (DAT-09)"
        )


def dossier_poste_refuse(systeme, dossier):
    """Motif de refus d'un dossier de données de poste, ou None. Les données vont dans un dossier DÉDIÉ choisi par le MOA."""
    if ".." in dossier.split("/"):
        return "chemin relatif (..) refusé"
    if systeme == "windows":
        if not re.match(r"^[A-Za-z]:/[^/]", dossier):
            return "un dossier sur un disque Windows est exigé (lettre, barres obliques : D:/Souverain)"
        reste = dossier[2:]
        if any(reste.lower() == c.lower() or reste.lower().startswith(c.lower() + "/") for c in DOSSIERS_WINDOWS_ARBRES):
            return "dossier du système Windows refusé"
        return None
    if not dossier.startswith("/"):
        return "un chemin absolu est exigé"
    if dossier.rstrip("/") in DOSSIERS_SYSTEME_EXACTS or dossier == "/":
        return "racine ou dossier commun du système : choisir un dossier DÉDIÉ"
    if any(dossier == c or dossier.startswith(c + "/") for c in DOSSIERS_SYSTEME_ARBRES):
        return "dossier du système refusé"
    return None


def valider_postes(inv, erreurs):
    """Nœuds de stockage sur postes d'administrateurs (rôles noeud-stockage-poste-linux, -windows, -macos ; ADR-07, INV-06). Un poste
    REJOINT la grappe d'objets Garage existante comme un Android : ni k3s ni base de données, aucune des trois copies de serveurs
    (DAT-09, CLU-09) n'est remplacée, et les appareils (Android et postes confondus) ne sont jamais majoritaires."""
    machines = inv["machines"]
    postes = [m for m in machines if any(r in ROLES_POSTE for r in m["roles"])]
    androids = [m for m in machines if "noeud-stockage-android" in m["roles"]]
    for i, m in enumerate(machines):
        p = f"machines[{i}] ({m['nom']})"
        roles_poste = [r for r in m["roles"] if r in ROLES_POSTE]
        if "poste" in m and not roles_poste:
            erreurs.append(f"{p} : le bloc « poste » exige un rôle noeud-stockage-poste-linux, -windows ou -macos")
        if "windows" in m and "noeud-stockage-poste-windows" not in m["roles"]:
            erreurs.append(f"{p} : le bloc « windows » exige le rôle noeud-stockage-poste-windows")
        if "macos" in m and "noeud-stockage-poste-macos" not in m["roles"]:
            erreurs.append(f"{p} : le bloc « macos » exige le rôle noeud-stockage-poste-macos")
    if not postes:
        return
    serveurs = [m for m in machines if "objets" in m.get("donnees", {}).get("porte", [])]
    grappe_objets = any("stockage-objets" in m["roles"] for m in machines) and "objets" in inv.get("donnees", {})
    if not grappe_objets:
        erreurs.append(
            "noeud-stockage-poste : aucune grappe d'objets à rejoindre (le rôle stockage-objets et donnees.objets sont obligatoires) ; "
            "un poste n'est pas un nouveau type de stockage (INV-06)"
        )
    for m in postes:
        i = machines.index(m)
        p = f"machines[{i}] ({m['nom']})"
        roles_poste = [r for r in m["roles"] if r in ROLES_POSTE]
        if len(roles_poste) > 1:
            erreurs.append(f"{p} : un poste ne porte qu'un seul rôle noeud-stockage-poste-* ({', '.join(roles_poste)})")
        systeme = ROLES_POSTE[roles_poste[0]]
        if "poste" not in m:
            erreurs.append(f"{p} : le rôle {roles_poste[0]} exige le bloc « poste » (dossier, capacite, zone)")
            continue
        roles_en_trop = [r for r in m["roles"] if r not in ROLES_POSTE]
        if roles_en_trop:
            erreurs.append(f"{p} : un poste ne porte que son rôle noeud-stockage-poste-* (ni k3s ni base de données : {', '.join(roles_en_trop)})")
        if "donnees" in m:
            erreurs.append(f"{p} : un poste n'a pas de bloc « donnees » (il ne porte aucune des trois répliques de la grappe)")
        if "android" in m:
            erreurs.append(f"{p} : un poste n'a pas de bloc « android »")
        if systeme == "windows" and "windows" not in m:
            erreurs.append(f"{p} : le rôle noeud-stockage-poste-windows exige le bloc « windows » (distribution WSL2 à nommer : décision du MOA)")
        if systeme == "windows" and "windows" in m:
            w = m["windows"]
            if ("archive_racine" in w) != ("archive_racine_sha256" in w):
                erreurs.append(f"{p}.windows : archive_racine et archive_racine_sha256 vont ensemble (aucune distribution importée sans somme déclarée)")
        if systeme == "macos" and not m.get("macos", {}).get("moteur"):
            ALERTES.append(
                f"{m['nom']} : macos.moteur absent : le moteur Linux d'un Mac est à choisir par le MOA (ENG-01, ENG-11) ; "
                "l'installateur macOS refusera de poser (code 9) tant qu'il n'est pas renseigné"
            )
        a = m["poste"]
        if systeme == "windows" and a["dossier"][:2].upper() == "C:":
            ALERTES.append(f"{m['nom']} : les données sont sur le disque système C: : un disque de données dédié est préférable (guide)")
        motif = dossier_poste_refuse(systeme, a["dossier"])
        if motif:
            erreurs.append(f"{p}.poste.dossier : « {a['dossier']} » : {motif}")
        if "grappe" in a and a["grappe"].split("@", 1)[1].rsplit(":", 1)[0] == m["adresse"]:
            erreurs.append(f"{p}.poste.grappe : l'adresse d'un pair de la grappe ne peut pas être celle du poste lui-même")
    if len(androids) <= len(serveurs) and len(androids) + len(postes) > len(serveurs):
        erreurs.append(
            f"noeud-stockage-poste : {len(androids)} Android et {len(postes)} poste(s) pour {len(serveurs)} serveur(s) porteur(s) d'objets ; "
            "les appareils ne doivent jamais être majoritaires (un poste n'est pas un serveur)"
        )
    zones_serveurs = {m["donnees"]["zone"] for m in serveurs}
    zones_android = {m["android"]["zone"] for m in androids if "android" in m}
    zones_postes = {m["poste"]["zone"] for m in postes if "poste" in m}
    for z in sorted(zones_postes - zones_serveurs - zones_android):
        ALERTES.append(
            f"placement objets : la zone « {z} » n'est portée que par des postes (zone fragile : un portable s'endort, un disque se débranche) ; "
            "elle ne compte pas dans les trois zones de serveurs exigées (DAT-09)"
        )


def valider(inv, schema):
    ALERTES.clear()
    erreurs = []
    valider_schema(inv, schema, "inventaire", erreurs)
    if not erreurs:
        valider_semantique(inv, erreurs)
    return erreurs


def q(v):
    return shlex.quote(str(v))


def exporter(inv, nom):
    machines = inv["machines"]
    m = next((x for x in machines if x["nom"] == nom), None)
    if m is None:
        raise SystemExit(f"machine « {nom} » absente de l'inventaire (machines : {', '.join(x['nom'] for x in machines)})")
    roles = [r for r in ROLES_ORDRE if r in m["roles"]]
    controles = [x for x in machines if "serveur-controle" in x["roles"]]
    sources = inv.get("sources", {})
    out = {
        "INV_DOMAINE": inv["domaine"],
        "INV_REGION": inv["region"],
        "INV_VIP": inv["api_virtuelle"].split("/")[0],
        "INV_VIP_CIDR": inv["api_virtuelle"],
        "INV_REGISTRE": inv["registre_images"],
        "INV_MACHINE": m["nom"],
        "INV_ADRESSE": m["adresse"],
        "INV_INTERFACE": m["interface"],
        "INV_ROLES": " ".join(roles),
        "INV_SERVEURS": " ".join(f"{x['nom']}={x['adresse']}" for x in controles),
        "INV_PREMIER_SERVEUR": controles[0]["nom"] if controles else "",
        "INV_PREMIER_ADRESSE": controles[0]["adresse"] if controles else "",
        "INV_RANG_SERVEUR": next((i for i, x in enumerate(controles) if x["nom"] == nom), -1),
        "INV_SOURCES_BINAIRES": sources.get("binaires", ""),
        "INV_SOURCES_LOCALES": sources.get("dossier_local", ""),
        "INV_K3S_SHA256": sources.get("k3s_sha256", ""),
        "INV_SOCLE_PAIR": m.get("socle", {}).get("pair", ""),
        "INV_NOEUD_ID": m.get("noeud", {}).get("id", ""),
        "INV_SOCLES": " ".join(f"{x['nom']}={x['adresse']}" for x in machines if "socle" in x["roles"]),
    }
    aa = inv.get("acces_admin")
    out["INV_ACCES_ADMIN_RESEAU"] = aa["reseau"] if aa else ""
    out["INV_ACCES_ADMIN_HOTE"] = aa["hote"] if aa else ""
    pc = inv.get("portail_clients")
    out["INV_PORTAIL_CLIENTS_HOTE"] = pc["hote"] if pc else ""
    out["INV_PASSERELLES"] = " ".join(f"{x['nom']}={x['adresse']}" for x in machines if "passerelle" in x["roles"])
    dn = m.get("donnees")
    cfg = inv.get("donnees", {})
    out["INV_DONNEES_ZONE"] = dn["zone"] if dn else ""
    out["INV_DONNEES_PORTE"] = " ".join(dn["porte"]) if dn else ""
    out["INV_PART_LOCAL"] = dn.get("partitions", {}).get("local", "") if dn else ""
    out["INV_PART_BLOCS"] = dn.get("partitions", {}).get("blocs", "") if dn else ""
    for genre in ("objets", "blocs", "postgres", "mariadb"):
        out[f"INV_PORTEURS_{genre.upper()}"] = " ".join(
            f"{x['nom']}={x['donnees']['zone']}" for x in machines if genre in x.get("donnees", {}).get("porte", [])
        )
    an = m.get("android")
    out["INV_ANDROID_CARTE"] = an["carte"] if an else ""
    out["INV_ANDROID_CAPACITE"] = an["capacite"] if an else ""
    out["INV_ANDROID_ZONE"] = an["zone"] if an else ""
    out["INV_ANDROID_GRAPPE"] = an.get("grappe", "") if an else ""
    out["INV_ANDROID_PORT_RPC"] = an.get("port_rpc", 3901) if an else ""
    out["INV_ANDROID_PORT_S3"] = an.get("port_s3", 3900) if an else ""
    out["INV_ANDROID_PORT_ADMIN"] = an.get("port_admin", 3903) if an else ""
    out["INV_ANDROID_NOEUDS"] = " ".join(f"{x['nom']}={x['android']['zone']}" for x in machines if "android" in x)
    po = m.get("poste")
    out["INV_POSTE_DOSSIER"] = po["dossier"] if po else ""
    out["INV_POSTE_CAPACITE"] = po["capacite"] if po else ""
    out["INV_POSTE_ZONE"] = po["zone"] if po else ""
    out["INV_POSTE_GRAPPE"] = po.get("grappe", "") if po else ""
    out["INV_POSTE_PORT_RPC"] = po.get("port_rpc", 3901) if po else ""
    out["INV_POSTE_PORT_S3"] = po.get("port_s3", 3900) if po else ""
    out["INV_POSTE_PORT_ADMIN"] = po.get("port_admin", 3903) if po else ""
    out["INV_POSTE_NOEUDS"] = " ".join(f"{x['nom']}={x['poste']['zone']}" for x in machines if "poste" in x)
    wi = m.get("windows", {})
    out["INV_WINDOWS_DISTRIBUTION"] = wi.get("distribution", "")
    out["INV_WINDOWS_ARCHIVE_RACINE"] = wi.get("archive_racine", "")
    out["INV_WINDOWS_ARCHIVE_SHA256"] = wi.get("archive_racine_sha256", "")
    out["INV_MACOS_MOTEUR"] = m.get("macos", {}).get("moteur", "")
    out["INV_CLASSES"] = " ".join(cfg.get("classes", []))
    out["INV_OBJETS_REPLIQUES"] = cfg.get("objets", {}).get("repliques", "")
    out["INV_OBJETS_VOLUME"] = cfg.get("objets", {}).get("volume", "")
    out["INV_OBJETS_CAPACITE"] = cfg.get("objets", {}).get("capacite", "")
    out["INV_BLOCS_REPLIQUES"] = cfg.get("blocs", {}).get("repliques", "")
    out["INV_POSTGRES_INSTANCES"] = cfg.get("postgres", {}).get("instances", "")
    out["INV_POSTGRES_VOLUME"] = cfg.get("postgres", {}).get("volume", "")
    out["INV_MARIADB_MEMBRES"] = cfg.get("mariadb", {}).get("membres", "")
    out["INV_MARIADB_VOLUME"] = cfg.get("mariadb", {}).get("volume", "")
    out["INV_ALERTES"] = "|".join(ALERTES)
    dh = m.get("dhcp")
    if dh:
        out.update(
            {
                "INV_DHCP_RESEAU": dh["reseau"],
                "INV_DHCP_DEBUT": dh["plage_debut"],
                "INV_DHCP_FIN": dh["plage_fin"],
                "INV_DHCP_ROUTEUR": dh["routeur"],
                "INV_DHCP_DNS": ",".join(dh.get("serveurs_dns", [])),
                "INV_DHCP_NTP": ",".join(dh.get("serveurs_ntp", [])),
                "INV_DHCP_BAIL": dh.get("duree_bail", 3600),
            }
        )
    rg = m.get("registre")
    if rg:
        out.update(
            {
                "INV_REGISTRE_AMORCAGE": rg["amorcage"],
                "INV_REGISTRE_ARCHIVE": rg.get("archive", ""),
                "INV_REGISTRE_ARCHIVE_SHA256": rg.get("archive_sha256", ""),
                "INV_REGISTRE_TLS": "non" if rg.get("tls") is False else "oui",
            }
        )
    d = m.get("dns")
    if d:
        f = d.get("frontal", {})
        out.update(
            {
                "INV_DNS_FONCTION": d["fonction"],
                "INV_DNS_ADRESSE": d["adresse_autorite"],
                "INV_DNS_ADMIN": d["reseau_administration"],
                "INV_DNS_PRIMAIRE": d.get("primaire", ""),
                "INV_DNS_SECONDAIRES": ",".join(d.get("secondaires", [])),
                "INV_DNS_FRONTAL_ADRESSE": f.get("adresse", ""),
                "INV_DNS_FRONTAL_RESEAUX": ",".join(f.get("reseaux_locaux", [])),
                "INV_DNS_EXTENSIONS": ",".join(f.get("extensions", [])),
                "INV_DNS_DEBIT": f.get("debit_par_source", 50),
                "INV_DNS_CERT_PROVISOIRE": "oui" if f.get("certificat_provisoire") else "non",
            }
        )
    secondaires = [x for x in machines if "dns" in x["roles"] and x.get("dns", {}).get("fonction") == "secondaire"]
    out["INV_DNS_TOUS_SECONDAIRES"] = ",".join(x["dns"]["adresse_autorite"] for x in secondaires)
    g = m.get("passerelle")
    if g:
        out["INV_PASSERELLE_IMAGE"] = g["image"]
        out["INV_PASSERELLE_EMPREINTE"] = g["empreinte"]
    i = m.get("identite")
    if i:
        out["INV_KC_HOTE"] = i["hote"]
        out["INV_KC_MANDATAIRES"] = i["mandataires"]
        out["INV_KC_EXTENSION_SHA256"] = i.get("extension_sha256", "")
    p = m.get("plateforme")
    if p:
        out["INV_API_DEPOT"] = p["api"]["depot"]
        out["INV_API_EMPREINTE"] = p["api"]["empreinte"]
        out["INV_PANNEAU_DEPOT"] = p["panneau"]["depot"]
        out["INV_PANNEAU_EMPREINTE"] = p["panneau"]["empreinte"]
    sp = m.get("supervision")
    if sp:
        out["INV_SUP_SMS"] = sp["passerelle_sms"]
    pk = m.get("pki")
    if pk:
        out["INV_PKI_HOTE"] = pk["hote"]
    ss = m.get("site_sauvegarde")
    if ss:
        out["INV_SITE_JEUX"] = " ".join(ss["zfs_jeux"])
        out["INV_SITE_GARAGE"] = ss["garage_donnees"]
        out["INV_SITE_CAPACITE"] = ss["garage_capacite"]
        out["INV_SITE_ECOUTE"] = ss.get("ecoute", "")
        out["INV_SITE_DEPOT_RESTIC"] = ss.get("depot_restic", "")
    av = m.get("antivirus")
    if av:
        out["INV_AV_ECOUTE"] = av.get("ecoute", "")
        out["INV_AV_MIROIR"] = av.get("miroir_signatures", "")
    return "".join(f"{k}={q(v)}\n" for k, v in out.items())


def main(argv):
    if (
        len(argv) < 4
        or argv[1] not in ("valider", "exporter", "partition")
        or (argv[1] == "exporter" and len(argv) != 5)
        or (argv[1] == "partition" and len(argv) != 6)
    ):
        print(__doc__, file=sys.stderr)
        return 2
    try:
        inv = charger(argv[2])
        with open(argv[3], encoding="utf-8") as f:
            schema = json.load(f)
    except (OSError, ValueError) as e:
        print(f"inventaire illisible : {e}", file=sys.stderr)
        return 3
    except Exception as e:  # erreur de syntaxe YAML
        print(f"inventaire illisible : {e}", file=sys.stderr)
        return 3
    if not isinstance(inv, dict):
        print("inventaire : un objet est attendu", file=sys.stderr)
        return 3
    erreurs = valider(inv, schema)
    if erreurs:
        for e in erreurs:
            print(f"inventaire invalide : {e}", file=sys.stderr)
        return 3
    if argv[1] == "valider":
        for a in ALERTES:
            print(f"inventaire alerte : {a}", file=sys.stderr)
    if argv[1] == "exporter":
        sys.stdout.write(exporter(inv, argv[4]))
    if argv[1] == "partition":
        m = next((x for x in inv["machines"] if x["nom"] == argv[4]), None)
        chemin = (m or {}).get("donnees", {}).get("partitions", {}).get(argv[5])
        if not chemin:
            print(f"machine « {argv[4]} » : aucune partition « {argv[5]} » déclarée dans l'inventaire", file=sys.stderr)
            return 3
        sys.stdout.write(chemin)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
