#!/usr/bin/env python3
"""Validation et lecture de l'inventaire d'installation (infra/installation/inventaire.schema.json).

Usage (python3 -I) :
  inventaire.py valider  <inventaire> <schema>
  inventaire.py exporter <inventaire> <schema> <machine>   → affectations shell (INV_*) sur la sortie standard

Dépendances : bibliothèque standard ; PyYAML (python3-yaml, présent avec cloud-init sur Ubuntu) seulement pour un
inventaire .yaml ; un inventaire .json n'en a pas besoin. Le validateur applique le sous-ensemble de JSON Schema
utilisé par le schéma (type, required, properties, additionalProperties, enum, pattern, minItems, uniqueItems,
items, minimum, maximum) ; tests/infra/installation.test.ts le recoupe avec la bibliothèque jsonschema.
Code de sortie 3 : inventaire invalide (messages sur l'erreur standard, un par défaut).
"""

import ipaddress
import json
import re
import shlex
import sys

ROLES_ORDRE = ["socle", "serveur-controle", "noeud-travail", "dns", "passerelle", "identite", "plateforme"]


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
    if len(controles) == 0 and any(set(m["roles"]) & {"noeud-travail", "plateforme"} for m in machines):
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
    sources = inv.get("sources", {})
    if "k3s_sha256" in sources and "binaires" not in sources and "dossier_local" not in sources:
        pass  # la somme déclarée est recoupée avec la publication, source par défaut comprise


def valider(inv, schema):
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
    return "".join(f"{k}={q(v)}\n" for k, v in out.items())


def main(argv):
    if len(argv) < 4 or argv[1] not in ("valider", "exporter") or (argv[1] == "exporter" and len(argv) != 5):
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
    if argv[1] == "exporter":
        sys.stdout.write(exporter(inv, argv[4]))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
