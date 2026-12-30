#!/usr/bin/env python3
"""Jonction d'une machine à une grille EN SERVICE (docs/exploitation/ajouter-une-machine.md) : code de jonction, registre des
jetons, fiche de la machine, placement incrémental, lecture de l'état de la grille. Bibliothèque standard seulement (PyYAML
pour une fiche .yaml, comme l'inventaire). À lancer avec « python3 -I ».

Le placement ne s'écrit pas ici : les seuils (trois répliques, trois zones, Android minoritaires) sont ceux de lib/inventaire.py
(REPLIQUES_TDR, DAT-09, CLU-09) ; ce fichier ne les abaisse pas et ne les redéfinit pas.

Sous-commandes (sortie : stdout = valeur, stderr = messages ; codes : 0 ok, 2 usage, 3 refus de placement ou de fiche,
9 code de jonction refusé, 10 retrait refusé) :
  code-emettre    --cle-maitre F --id I --api URL --ca SHA --zone Z --roles R,R --exp N --region R --domaine D --registre H
  code-lire       CODE [--cle-code F] [--maintenant N]            → JSON de la charge utile (ou refus 9)
  cle-code        --cle-maitre F --id I                           → clé propre au code (64 hexadécimaux), remise à part
  empreinte-ca    FICHIER_PEM                                     → sha256 du premier certificat (DER)
  fiche           FICHE CODE_JSON                                 → fiche validée contre le code (JSON) ou refus 3
  inventaire-reduit FICHE CODE_JSON                               → inventaire d'une seule machine (JSON), pour preflight.sh
  etat            NOEUDS.json [--layout F] [--statut F] [--instances N] → état de la grille (JSON)
  ajout           ETAT.json FICHE.json|DEMANDE.json               → valide « grille + machine » (alertes sur stderr)
  retrait         ETAT.json NOM                                   → valide le retrait, ou refus 10
  machines        ETAT.json [--json]                              → liste
  registre …      ajouter | revoquer | consommer | lister
"""

import base64
import hashlib
import hmac
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import inventaire as inv  # noqa: E402  (seuils du placement : une seule source)

E_PLACEMENT, E_CODE, E_RETRAIT = 3, 9, 10
VERSION_CODE = "SNJ1"
DUREE_MAX = 30 * 86400
DUREE_MIN = 60
# Rôles qu'une jonction peut autoriser. Le plan de contrôle (serveur-controle) ne se joint JAMAIS par cette voie.
ROLES_K8S = ("noeud-travail", "stockage-objets", "stockage-blocs")
ROLES_NATIFS = ("noeud-stockage-android", "noeud-stockage-poste")
ROLES_JOIGNABLES = ROLES_K8S + ROLES_NATIFS
CHAMPS_CODE = ("v", "id", "api", "ca", "zone", "roles", "exp", "region", "domaine", "registre")
RE_ZONE = re.compile(r"^[a-z][a-z0-9-]{1,30}$")
RE_NOM = re.compile(r"^[a-z][a-z0-9-]{0,40}[a-z0-9]$")
RE_ID = re.compile(r"^[0-9a-f]{12}$")
RE_CAP = re.compile(r"^[0-9]+[MGT]$")
RE_API = re.compile(r"^https://[0-9]{1,3}(\.[0-9]{1,3}){3}:[0-9]{2,5}$")
# Forme d'un secret : jeton k3s (K10…::server:…), jeton Garage/hex long hors champ « ca », mot de passe, clé privée.
RE_SECRET = re.compile(r"K10[0-9a-f]{20,}|::server:|BEGIN [A-Z ]*PRIVATE|[0-9a-f]{64}", re.I)


class Refus(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


# --- Durées et tailles ----------------------------------------------------------------------------------------------------


def duree_en_secondes(texte):
    m = re.fullmatch(r"([0-9]+)([smhd])", texte or "")
    if not m:
        raise Refus(2, f"durée « {texte} » invalide (exemples : 90m, 24h, 7d)")
    n = int(m.group(1)) * {"s": 1, "m": 60, "h": 3600, "d": 86400}[m.group(2)]
    if n < DUREE_MIN or n > DUREE_MAX:
        raise Refus(2, f"durée « {texte} » hors de 1 minute à 30 jours : un code de jonction ne doit pas vivre longtemps")
    return n


def taille_en_octets(texte):
    m = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)\s*([KMGT])i?B?", str(texte).strip(), re.I)
    if not m:
        return 0
    return float(m.group(1)) * {"K": 2**10, "M": 2**20, "G": 2**30, "T": 2**40}[m.group(2).upper()]


# --- Code de jonction ------------------------------------------------------------------------------------------------------


def b64u(octets):
    return base64.urlsafe_b64encode(octets).decode().rstrip("=")


def unb64u(texte):
    return base64.urlsafe_b64decode(texte + "=" * (-len(texte) % 4))


def cle_du_code(cle_maitre, ident):
    """Clé propre à un code : dérivée de la clé maîtresse du serveur de contrôle ; remise à part, jamais dans le code."""
    return hmac.new(cle_maitre.encode(), ("cle-code:" + ident).encode(), hashlib.sha256).hexdigest()


def _mac(cle_code, p):
    return hmac.new(cle_code.encode(), (VERSION_CODE + "." + p).encode(), hashlib.sha256).hexdigest()[:32]


def verifier_charge(c):
    """Forme stricte : exactement les champs prévus, aucun secret (ENG-10), rôles joignables, zone, expiration."""
    if not isinstance(c, dict) or set(c) != set(CHAMPS_CODE):
        extra = sorted(set(c) - set(CHAMPS_CODE)) if isinstance(c, dict) else []
        raise Refus(E_CODE, f"charge du code invalide (champs inattendus ou absents : {extra or 'forme'}) ; aucune donnée secrète n'est admise dans un code")
    for k in ("id", "api", "ca", "zone", "region", "domaine", "registre"):
        if not isinstance(c[k], str):
            raise Refus(E_CODE, f"champ {k} : chaîne attendue")
    if c["v"] != 1:
        raise Refus(E_CODE, f"version de charge « {c['v']} » non gérée")
    if not RE_ID.match(c["id"]):
        raise Refus(E_CODE, "identifiant du code invalide")
    if not RE_API.match(c["api"]):
        raise Refus(E_CODE, "adresse de l'API invalide (https://<IPv4>:<port> attendu)")
    if not re.fullmatch(r"[0-9a-f]{64}", c["ca"]):
        raise Refus(E_CODE, "empreinte de l'autorité de certification invalide (64 hexadécimaux)")
    if not RE_ZONE.match(c["zone"]):
        raise Refus(E_CODE, "zone invalide")
    if not isinstance(c["roles"], list) or not c["roles"] or len(set(c["roles"])) != len(c["roles"]):
        raise Refus(E_CODE, "rôles : liste non vide, sans doublon")
    for r in c["roles"]:
        if r == "serveur-controle":
            raise Refus(E_CODE, "serveur-controle ne se joint jamais par un code de jonction (cérémonie séparée : plan de contrôle)")
        if r not in ROLES_JOIGNABLES:
            raise Refus(E_CODE, f"rôle « {r} » non joignable (admis : {', '.join(ROLES_JOIGNABLES)})")
    if not isinstance(c["exp"], int) or isinstance(c["exp"], bool):
        raise Refus(E_CODE, "expiration : entier (secondes UTC) attendu")
    # Recherche d'un secret dans tous les champs sauf l'empreinte publique de l'autorité de certification.
    for k, v in c.items():
        if k not in ("ca", "exp", "v") and isinstance(v, (str, list)) and RE_SECRET.search(json.dumps(v)):
            raise Refus(E_CODE, f"champ {k} : forme de secret détectée (jeton, clé) ; un code ne porte jamais de secret (ENG-10)")


def emettre_code(cle_code, charge):
    verifier_charge(charge)
    p = b64u(json.dumps(charge, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode())
    return f"{VERSION_CODE}.{p}.{_mac(cle_code, p)}"


def lire_code(code, cle_code=None, maintenant=None):
    """Décode et contrôle un code. Sans clé du code : forme et expiration seulement (MAC « non vérifié »)."""
    parts = (code or "").strip().split(".")
    if len(parts) != 3 or parts[0] != VERSION_CODE:
        raise Refus(E_CODE, "code de jonction illisible (format SNJ1.<charge>.<contrôle> attendu)")
    try:
        charge = json.loads(unb64u(parts[1]).decode())
    except (ValueError, UnicodeDecodeError) as e:
        raise Refus(E_CODE, f"code de jonction illisible : {e}")
    if cle_code is not None and not hmac.compare_digest(_mac(cle_code, parts[1]), parts[2]):
        raise Refus(E_CODE, "code de jonction falsifié ou clé du code fausse (contrôle MAC refusé)")
    verifier_charge(charge)
    now = int(time.time() if maintenant is None else maintenant)
    if charge["exp"] <= now:
        raise Refus(E_CODE, f"code de jonction expiré (le {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(charge['exp']))}) : en demander un nouveau")
    return charge


def empreinte_ca(chemin):
    """sha256 du DER du premier certificat d'un fichier PEM (k3s /cacerts, server-ca.crt)."""
    texte = open(chemin, encoding="utf-8").read()
    m = re.search(r"-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----", texte)
    if not m:
        raise Refus(2, f"{chemin} : aucun certificat PEM")
    return hashlib.sha256(base64.b64decode("".join(m.group(1).split()))).hexdigest()


# --- Registre des jetons (serveur de contrôle) -----------------------------------------------------------------------------


def _reg_lire(chemin):
    if not os.path.exists(chemin):
        return {"jetons": {}}
    with open(chemin, encoding="utf-8") as f:
        return json.load(f)


def _reg_ecrire(chemin, reg):
    os.makedirs(os.path.dirname(chemin), exist_ok=True)
    tmp = chemin + ".nouveau"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(reg, f, indent=1, sort_keys=True)
    os.replace(tmp, chemin)


def registre(args):
    op, chemin = args[0], args[1]
    reg = _reg_lire(chemin)
    j = reg["jetons"]
    maintenant = int(os.environ.get("SOUVERAIN_MAINTENANT", time.time()))
    if op == "ajouter":  # id zone roles(virgules) exp usages id_jeton_k3s
        ident, zone, roles, exp, usages, jeton_k3s = args[2:8]
        j[ident] = {"zone": zone, "roles": roles.split(","), "exp": int(exp), "usages_max": int(usages), "machines": [], "etat": "valide", "jeton_k3s": jeton_k3s}
    elif op == "revoquer":
        ident = args[2]
        if ident not in j:
            raise Refus(E_CODE, f"code {ident} inconnu du registre")
        j[ident]["etat"] = "revoque"
        print(j[ident].get("jeton_k3s", ""))
    elif op == "consommer":  # id machine zone roles(virgules) : usage unique, idempotent pour la même machine
        ident, machine, zone, roles = args[2:6]
        e = j.get(ident)
        if e is None:
            raise Refus(E_CODE, f"code {ident} inconnu du registre : machine refusée")
        if e["etat"] == "revoque":
            raise Refus(E_CODE, f"code {ident} révoqué : machine refusée")
        if machine in e["machines"]:
            print("deja")
            return 0
        if e["exp"] <= maintenant and not e["machines"]:
            raise Refus(E_CODE, f"code {ident} expiré avant l'admission de {machine}")
        if len(e["machines"]) >= e["usages_max"]:
            raise Refus(E_CODE, f"code {ident} déjà utilisé {len(e['machines'])} fois (maximum {e['usages_max']}) : machine refusée")
        if zone != e["zone"]:
            raise Refus(E_CODE, f"zone déclarée « {zone} » différente de la zone autorisée par le code « {e['zone']} »")
        hors = sorted(set(roles.split(",")) - set(e["roles"]))
        if hors:
            raise Refus(E_CODE, f"rôle(s) {', '.join(hors)} non autorisé(s) par le code (autorisés : {', '.join(e['roles'])})")
        e["machines"].append(machine)
        print("consomme")
    elif op == "lister":
        for ident, e in sorted(j.items()):
            etat = e["etat"] if e["etat"] == "revoque" else ("expire" if e["exp"] <= maintenant and not e["machines"] else ("utilise" if len(e["machines"]) >= e["usages_max"] else "valide"))
            print(f"{ident} {etat} zone={e['zone']} roles={','.join(e['roles'])} exp={e['exp']} machines={','.join(e['machines']) or '-'}")
        return 0
    else:
        raise Refus(2, f"registre : opération inconnue « {op} »")
    _reg_ecrire(chemin, reg)
    return 0


# --- Fiche de la machine ----------------------------------------------------------------------------------------------------

CHAMPS_FICHE = {"nom", "adresse", "interface", "zone", "roles", "capacite", "dossier_donnees", "dossier_blocs"}


def charger_fiche(chemin):
    try:
        return inv.charger(chemin)
    except (OSError, ValueError) as e:
        raise Refus(E_PLACEMENT, f"fiche illisible : {e}")
    except SystemExit as e:
        raise Refus(E_PLACEMENT, str(e))
    except Exception as e:  # YAML invalide
        raise Refus(E_PLACEMENT, f"fiche illisible : {e}")


def valider_fiche(f, charge):
    """Fiche contre elle-même et contre le code : zone autorisée, rôles autorisés, jamais serveur-controle."""
    e = []
    if not isinstance(f, dict):
        raise Refus(E_PLACEMENT, "fiche : un objet est attendu")
    for k in sorted(set(f) - CHAMPS_FICHE):
        e.append(f"fiche : propriété « {k} » inconnue")
    for k in ("nom", "adresse", "interface", "zone", "roles"):
        if k not in f:
            e.append(f"fiche : propriété « {k} » obligatoire")
    if e:
        raise Refus(E_PLACEMENT, "\n".join(e))
    if not RE_NOM.match(str(f["nom"])):
        e.append("fiche.nom : format invalide")
    if not re.fullmatch(r"[0-9]{1,3}(\.[0-9]{1,3}){3}", str(f["adresse"])):
        e.append("fiche.adresse : IPv4 invalide")
    if not re.fullmatch(r"[a-z][a-z0-9._-]{0,14}", str(f["interface"])):
        e.append("fiche.interface : format invalide")
    if not RE_ZONE.match(str(f["zone"])):
        e.append("fiche.zone : format invalide")
    roles = f["roles"]
    if not isinstance(roles, list) or not roles:
        e.append("fiche.roles : liste non vide attendue")
        roles = []
    for r in roles:
        if r == "serveur-controle":
            e.append("fiche.roles : serveur-controle ne se joint jamais par cette voie (cérémonie séparée : plan de contrôle)")
        elif r not in ROLES_JOIGNABLES:
            e.append(f"fiche.roles : « {r} » non joignable (admis : {', '.join(ROLES_JOIGNABLES)})")
        elif charge is not None and r not in charge["roles"]:
            e.append(f"fiche.roles : « {r} » n'est pas autorisé par le code (autorisés : {', '.join(charge['roles'])})")
    if set(roles) & set(ROLES_NATIFS) and set(roles) & set(ROLES_K8S):
        e.append("fiche.roles : un nœud natif (téléphone, poste) ne porte pas k3s : ses rôles sont exclusifs")
    if charge is not None and f.get("zone") != charge["zone"]:
        e.append(f"fiche.zone : « {f.get('zone')} » diffère de la zone autorisée par le code « {charge['zone']} »")
    if (set(roles) & {"stockage-objets", "stockage-blocs", *ROLES_NATIFS}) and not RE_CAP.match(str(f.get("capacite", ""))):
        e.append("fiche.capacite : capacité déclarée obligatoire pour un rôle de stockage (exemple : 500G) ; jamais plus que l'espace réel")
    if "stockage-objets" in roles and not str(f.get("dossier_donnees", "")).startswith("/"):
        e.append("fiche.dossier_donnees : chemin absolu d'une partition dédiée obligatoire pour stockage-objets")
    if "stockage-blocs" in roles and not str(f.get("dossier_blocs", "")).startswith("/"):
        e.append("fiche.dossier_blocs : chemin absolu d'une partition dédiée obligatoire pour stockage-blocs")
    if e:
        raise Refus(E_PLACEMENT, "\n".join(e))
    return f


def inventaire_reduit(f, c):
    """Inventaire d'UNE machine (schéma complet inchangé) : sert à preflight.sh et au rôle noeud-travail. Les rôles de stockage
    s'expriment par « donnees.porte » ; l'agent k3s est toujours posé (une machine qui stocke est d'abord membre de la grappe)."""
    ip = c["api"].split("//")[1].rsplit(":", 1)[0]
    m = {"nom": f["nom"], "adresse": f["adresse"], "interface": f["interface"], "roles": ["noeud-travail"], "noeud": {"id": f"{f['nom']}-{c['id']}"}}
    porte = [g for r, g in (("stockage-objets", "objets"), ("stockage-blocs", "blocs")) if r in f["roles"]]
    if porte:
        parts = {}
        if f.get("dossier_donnees"):
            parts["local"] = f["dossier_donnees"]
        if f.get("dossier_blocs"):
            parts["blocs"] = f["dossier_blocs"]
        m["donnees"] = {"zone": f["zone"], "porte": porte, "partitions": parts}
    sortie = {"version": 1, "domaine": c["domaine"], "region": c["region"], "api_virtuelle": ip + "/32", "registre_images": c["registre"], "machines": [m]}
    # Machine sans accès à Internet : sources locales ou miroir de binaires du MOA (comme l'inventaire complet).
    if os.environ.get("SOUVERAIN_SOURCES_LOCALES"):
        sortie["sources"] = {"dossier_local": os.environ["SOUVERAIN_SOURCES_LOCALES"]}
    elif os.environ.get("SOUVERAIN_SOURCES_BINAIRES"):
        sortie["sources"] = {"binaires": os.environ["SOUVERAIN_SOURCES_BINAIRES"]}
    return sortie


# --- État de la grille (lu sur la grille en service ; la grille est l'autorité) ----------------------------------------------


def _lignes_tableau(texte, titre):
    """Lignes d'un tableau « ==== TITRE ==== » de la ligne de commande de Garage (en-tête ignoré)."""
    dedans, vues = False, []
    for ligne in texte.splitlines():
        if ligne.startswith("===="):
            dedans = titre in ligne.upper()
            continue
        if dedans and ligne.strip() and not ligne.lstrip().upper().startswith("ID"):
            vues.append(ligne.split())
    return vues


def etat_depuis_grille(noeuds, layout="", statut="", instances=0, pods=None):
    """noeuds : sortie JSON de « kubectl get nodes » ; layout et statut : textes de « garage layout show » et « garage status » ;
    pods : {identifiant court de l'instance Garage: nom du nœud}. Les entrées du layout qui ne sont l'instance d'aucun pod sont
    des nœuds NATIFS (Android, poste)."""
    pods = pods or {}
    machines = []
    for n in noeuds.get("items", []):
        lab = n["metadata"].get("labels", {})
        ann = n["metadata"].get("annotations", {})
        roles = []
        if "node-role.kubernetes.io/control-plane" in lab or "node-role.kubernetes.io/master" in lab:
            roles.append("serveur-controle")
        else:
            roles.append("noeud-travail")
        porte = []
        if lab.get("souverain.internal/donnees-objets") == "true":
            roles.append("stockage-objets")
            porte.append("objets")
        if lab.get("souverain.internal/donnees-blocs") == "true":
            roles.append("stockage-blocs")
            porte.append("blocs")
        pret = any(c.get("type") == "Ready" and c.get("status") == "True" for c in n.get("status", {}).get("conditions", []))
        teintes = [t.get("key") for t in n.get("spec", {}).get("taints", []) or []]
        admis = "souverain.internal/non-admis" not in teintes
        machines.append(
            {
                "nom": n["metadata"]["name"],
                "type": "noeud",
                "zone": lab.get("topology.kubernetes.io/zone", ""),
                "roles": roles,
                "porte": porte,
                "pret": bool(pret and admis),
                "admis": admis,
                "capacite": ann.get("souverain.internal/capacite", lab.get("souverain.internal/capacite-declaree", "")),
                "jonction": lab.get("souverain.internal/jonction", ""),
                "zone_declaree": lab.get("souverain.internal/zone-declaree", ""),
                "roles_declares": [x for x in lab.get("souverain.internal/roles-declares", "").split(".") if x],
            }
        )
    hors_service = {l[0] for l in _lignes_tableau(statut, "FAILED")}
    for l in _lignes_tableau(layout, "CURRENT CLUSTER LAYOUT"):
        ident = l[0]
        if ident in pods or len(l) < 3 or not re.fullmatch(r"[0-9a-f]{16}", ident):
            continue
        machines.append(
            {
                "nom": ident,
                "type": "natif",
                "zone": l[2],
                "roles": ["noeud-stockage-android"],
                "porte": [],
                "pret": ident not in hors_service,
                "admis": True,
                "capacite": f"{l[3]}{l[4][0]}" if len(l) > 4 and re.fullmatch(r"[0-9.]+", l[3]) else "",
            }
        )
    return {
        "version": 1,
        "replication": {"objets": inv.REPLIQUES_TDR, "blocs": inv.REPLIQUES_TDR},
        "instances_objets": int(instances),
        "machines": machines,
    }


# --- Placement incrémental --------------------------------------------------------------------------------------------------


def _serveurs(machines, genre):
    return [m for m in machines if m["type"] == "noeud" and genre in m.get("porte", [])]


def verifier_placement(machines, genres, etat, alertes=None):
    """Règles de lib/inventaire.py appliquées à l'état APRÈS changement. Retourne les erreurs (liste de textes)."""
    erreurs = []
    alertes = alertes if alertes is not None else []
    n = inv.REPLIQUES_TDR
    for genre in genres:
        serveurs = _serveurs(machines, genre)
        if len(serveurs) < n:
            erreurs.append(
                f"placement {genre} : {len(serveurs)} machine(s) porteuse(s) pour {n} répliques ; il en faut {n} DISTINCTES au moins "
                f"({inv.EXIGENCE[genre]}, CLU-09), sinon une panne passe sous le quorum de {inv._quorum(n)}"
            )
            continue
        zones = sorted({m["zone"] for m in serveurs})
        if genre == "objets" and len(zones) < 3:
            erreurs.append(f"placement objets : {len(zones)} zone(s) physique(s) ({', '.join(zones)}) ; Garage exige trois zones au minimum (DAT-09)")
        elif len(zones) < n:
            alertes.append(f"placement {genre} : {len(zones)} zone(s) pour {n} répliques ; la perte d'une zone entière peut faire passer sous le quorum (CLU-09)")
        if len(serveurs) == n:
            alertes.append(f"placement {genre} : aucune machine de réserve ({n} porteuses pour {n} répliques) ; la reconstruction attend le remplacement de la machine (TDR §8.4 : n ≥ R+1 = {n + 1})")
        if genre == "objets":
            caps = {}
            for m in serveurs:
                caps[m["zone"]] = caps.get(m["zone"], 0) + taille_en_octets(m.get("capacite", ""))
            if len(caps) == 3 and all(v > 0 for v in caps.values()) and max(caps.values()) > 2 * min(caps.values()):
                alertes.append(
                    "placement objets : avec exactement trois zones, chaque zone garde une copie complète : la capacité utilisable est celle de la PLUS PETITE zone "
                    f"({min(caps, key=caps.get)}) ; ajouter des machines dans les autres zones n'augmente pas la capacité utile tant qu'elle n'est pas augmentée aussi"
                )
    natifs = [m for m in machines if m["type"] == "natif" or set(m["roles"]) & set(ROLES_NATIFS)]
    serveurs_objets = _serveurs(machines, "objets")
    if natifs and len(natifs) > len(serveurs_objets):
        erreurs.append(
            f"noeud-stockage : {len(natifs)} nœud(s) natif(s) (téléphone, poste) pour {len(serveurs_objets)} serveur(s) porteur(s) d'objets ; "
            "les téléphones ne doivent jamais être majoritaires (un téléphone n'est pas un serveur)"
        )
    zones_serveurs = {m["zone"] for m in serveurs_objets}
    for z in sorted({m["zone"] for m in natifs} - zones_serveurs):
        alertes.append(f"placement objets : la zone « {z} » n'est portée que par des nœuds natifs (zone fragile) ; elle ne compte pas dans les trois zones de serveurs (DAT-09)")
    return erreurs


def valider_ajout(etat, demande, alertes=None):
    """La grille existante + la machine qui arrive. Idempotent : une machine déjà présente, identique, passe sans changement.
    Refus si le résultat ne respecte pas les règles ; une grille déjà dégradée ne l'est pas davantage par l'arrivée."""
    alertes = alertes if alertes is not None else []
    nom, zone, roles = demande["nom"], demande["zone"], list(demande["roles"])
    if "serveur-controle" in roles:
        return ["serveur-controle ne se joint jamais par cette voie (cérémonie séparée : plan de contrôle)"]
    inconnus = [r for r in roles if r not in ROLES_JOIGNABLES]
    if inconnus:
        return [f"rôle(s) non joignable(s) : {', '.join(inconnus)}"]
    natif = bool(set(roles) & set(ROLES_NATIFS))
    existante = next((m for m in etat["machines"] if m["nom"] == nom), None)
    if existante is not None:
        if existante["zone"] and existante["zone"] != zone:
            return [f"la machine {nom} est déjà dans la grille en zone « {existante['zone']} » ; la zone ne se change pas en silence (« {zone} » demandée) : la retirer d'abord"]
        deja = set(existante["roles"])
        if set(roles) - {"noeud-travail"} <= deja:
            alertes.append(f"la machine {nom} est déjà dans la grille avec ces rôles : rien à changer (idempotent)")
            return []
    porte = [g for r, g in (("stockage-objets", "objets"), ("stockage-blocs", "blocs")) if r in roles]
    apres = [m for m in etat["machines"] if m["nom"] != nom]
    nouvelle = {
        "nom": nom,
        "type": "natif" if natif else "noeud",
        "zone": zone,
        "roles": ["noeud-stockage-android"] if natif else (["noeud-travail"] + [r for r in roles if r != "noeud-travail"]),
        "porte": porte,
        "capacite": demande.get("capacite", ""),
    }
    if existante is not None:  # déjà membre : on garde ses rôles actuels et on ajoute les nouveaux
        nouvelle["roles"] = sorted(set(existante["roles"]) | set(nouvelle["roles"]))
        nouvelle["porte"] = sorted(set(existante.get("porte", [])) | set(porte))
        nouvelle["capacite"] = nouvelle["capacite"] or existante.get("capacite", "")
    apres.append(nouvelle)
    # Seuls les genres que la machine touche sont contrôlés : un simple nœud de travail n'aggrave ni ne répare le stockage.
    genres = ["objets"] if natif else porte
    # Le nouveau nœud ne doit rien affaiblir : tout genre déjà valide doit le rester.
    return verifier_placement(apres, genres, etat, alertes)


def valider_retrait(etat, nom, alertes=None):
    alertes = alertes if alertes is not None else []
    m = next((x for x in etat["machines"] if x["nom"] == nom), None)
    if m is None:
        return [f"machine « {nom} » absente de la grille"]
    if "serveur-controle" in m["roles"]:
        return ["un serveur de contrôle ne se retire pas par cette commande (cérémonie séparée : plan de contrôle, quorum etcd)"]
    reste = [x for x in etat["machines"] if x["nom"] != nom]
    genres = [g for g in ("objets", "blocs") if g in m.get("porte", [])]
    if m["type"] == "natif":
        genres = []
    erreurs = verifier_placement(reste, genres, etat, alertes) if genres else []
    # Aucune copie ne doit manquer déjà : une autre machine hors service fait passer sous trois copies vivantes.
    for g in genres:
        vivantes = [x for x in _serveurs(reste, g) if x["pret"]]
        if len(vivantes) < inv.REPLIQUES_TDR:
            erreurs.append(
                f"retrait de {nom} : il ne resterait que {len(vivantes)} machine(s) prête(s) pour {g} (trois copies exigées) ; "
                "réparer d'abord les machines hors service ou ajouter une machine, puis réessayer"
            )
    natifs_apres = [x for x in reste if x["type"] == "natif"]
    if natifs_apres and len(natifs_apres) > len(_serveurs(reste, "objets")):
        erreurs.append("retrait : les nœuds natifs deviendraient majoritaires")
    if m["type"] == "noeud" and not [x for x in reste if "noeud-travail" in x["roles"]]:
        erreurs.append("retrait : plus aucune machine de travail ne resterait")
    cls = [c for c in etat.get("classes", []) if c in inv.INSTANCES_CLASSE]
    travail = [x for x in reste if "noeud-travail" in x["roles"]]
    for c in cls:
        if len(travail) < inv.INSTANCES_CLASSE[c]:
            erreurs.append(f"retrait : la classe {c} exige {inv.INSTANCES_CLASSE[c]} machine(s) de travail distinctes (TDR §8.5, CLU-09) ; il n'en resterait que {len(travail)}")
    return erreurs


# --- Ligne de commande ------------------------------------------------------------------------------------------------------


def _json(chemin):
    with open(chemin, encoding="utf-8") as f:
        return json.load(f)


def _opt(args, nom, defaut=None):
    return args[args.index(nom) + 1] if nom in args else defaut


def main(argv):
    if len(argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    cmd, a = argv[1], argv[2:]
    try:
        if cmd == "code-emettre":
            cle = open(_opt(a, "--cle-maitre"), encoding="utf-8").read().strip()
            charge = {
                "v": 1, "id": _opt(a, "--id"), "api": _opt(a, "--api"), "ca": _opt(a, "--ca"), "zone": _opt(a, "--zone"),
                "roles": _opt(a, "--roles", "").split(","), "exp": int(_opt(a, "--exp")), "region": _opt(a, "--region"),
                "domaine": _opt(a, "--domaine"), "registre": _opt(a, "--registre"),
            }
            print(emettre_code(cle_du_code(cle, charge["id"]), charge))
        elif cmd == "cle-code":
            print(cle_du_code(open(_opt(a, "--cle-maitre"), encoding="utf-8").read().strip(), _opt(a, "--id")))
        elif cmd == "code-lire":
            cle = open(_opt(a, "--cle-code"), encoding="utf-8").read().strip() if _opt(a, "--cle-code") else None
            m = _opt(a, "--maintenant")
            print(json.dumps(lire_code(a[0], cle, int(m) if m else None), sort_keys=True))
        elif cmd == "empreinte-ca":
            print(empreinte_ca(a[0]))
        elif cmd == "fiche":
            c = _json(a[1]) if a[1] != "-" else None
            print(json.dumps(valider_fiche(charger_fiche(a[0]), c), sort_keys=True))
        elif cmd == "inventaire-reduit":
            c = _json(a[1])
            print(json.dumps(inventaire_reduit(valider_fiche(charger_fiche(a[0]), c), c), sort_keys=True))
        elif cmd == "etat":
            pods = {}
            if _opt(a, "--pods"):
                pods = dict(x.split("=", 1) for x in _opt(a, "--pods").split(",") if "=" in x)
            lire = lambda opt: open(_opt(a, opt), encoding="utf-8").read() if _opt(a, opt) else ""  # noqa: E731
            print(json.dumps(etat_depuis_grille(_json(a[0]), lire("--layout"), lire("--statut"), int(_opt(a, "--instances", 0)), pods), sort_keys=True))
        elif cmd == "ajout":
            alertes = []
            erreurs = valider_ajout(_json(a[0]), _json(a[1]), alertes)
            for x in alertes:
                print(f"alerte : {x}", file=sys.stderr)
            if erreurs:
                for x in erreurs:
                    print(f"refus : {x}", file=sys.stderr)
                return E_PLACEMENT
        elif cmd == "retrait":
            alertes = []
            erreurs = valider_retrait(_json(a[0]), a[1], alertes)
            for x in alertes:
                print(f"alerte : {x}", file=sys.stderr)
            if erreurs:
                for x in erreurs:
                    print(f"refus : {x}", file=sys.stderr)
                return E_RETRAIT
        elif cmd == "machines":
            etat = _json(a[0])
            if "--json" in a:
                print(json.dumps(etat["machines"], sort_keys=True, indent=1))
            else:
                print(f"{'NOM':<22} {'ZONE':<12} {'ROLES':<40} {'ETAT':<22} CAPACITE")
                for m in sorted(etat["machines"], key=lambda x: x["nom"]):
                    etat_txt = "prête" if m["pret"] else ("en attente d'admission" if not m.get("admis", True) else "HORS SERVICE")
                    print(f"{m['nom']:<22} {m['zone'] or '-':<12} {','.join(m['roles']):<40} {etat_txt:<22} {m.get('capacite') or '-'}")
        elif cmd == "champ":  # ETAT NOM CHAMP → valeur (listes séparées par des virgules, booléens oui/non)
            m = next((x for x in _json(a[0])["machines"] if x["nom"] == a[1]), None)
            if m is None:
                return 4
            v = m.get(a[2], "")
            print(",".join(v) if isinstance(v, list) else ("oui" if v is True else "non" if v is False else v))
        elif cmd == "compte":  # ETAT GENRE → nombre de serveurs porteurs (nœuds k3s)
            print(len(_serveurs(_json(a[0])["machines"], a[1])))
        elif cmd == "demande":  # ETAT NOM [--fiche FICHE.json] → demande d'admission (déclarations du nœud, sinon fiche)
            m = next((x for x in _json(a[0])["machines"] if x["nom"] == a[1]), None)
            if m is None:
                return 4
            d = {"nom": m["nom"], "zone": m.get("zone_declaree", ""), "roles": m.get("roles_declares", []), "capacite": m.get("capacite", "")}
            if _opt(a, "--fiche"):
                f = _json(_opt(a, "--fiche"))
                if f["zone"] != d["zone"] or sorted(f["roles"]) != sorted(d["roles"]):
                    raise Refus(E_PLACEMENT, "la fiche diffère des déclarations du nœud (zone ou rôles) : refus")
                d.update({"capacite": f.get("capacite", d["capacite"]), "dossier_blocs": f.get("dossier_blocs", "")})
            print(json.dumps(d, sort_keys=True))
        elif cmd == "registre":
            return registre(a)
        else:
            print(__doc__, file=sys.stderr)
            return 2
    except Refus as r:
        print(f"refus : {r.message}", file=sys.stderr)
        return r.code
    except (IndexError, TypeError, KeyError, ValueError) as e:
        print(f"usage ou entrée invalide : {type(e).__name__} {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
