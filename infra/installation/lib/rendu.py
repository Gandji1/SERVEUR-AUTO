#!/usr/bin/env python3
"""Rendu des manifestes de données du dépôt selon l'inventaire (placement multi-machines).

Usage (python3 -I) : rendu.py <genre> [--repliques N] [--volume Q] [--facteur F] < manifeste.yaml > rendu.yaml

Les manifestes du dépôt (infra/platform/*) sont ceux des bancs : ils NE sont JAMAIS modifiés sur disque. Ce rendu applique,
en mémoire, uniquement ce que l'inventaire décide : nombre de répliques, taille des volumes, et le sélecteur de nœuds qui
confine les répliques aux machines porteuses (étiquette souverain.internal/donnees-<genre>). Aucun composant, aucune version,
aucune image n'est changé ; la politique de tirage « Never » du banc devient « IfNotPresent » (le miroir interne sert l'image).

  objets   : StatefulSet « garage » (replicas, volume, sélecteur, politique de tirage) et facteur de réplication de garage.toml
  postgres : Cluster CloudNativePG (instances, volume, affinity.nodeSelector)
  mariadb  : MariaDB (replicas, volume, nodeSelector)
  blocs    : ConfigMap longhorn-default-setting (disques créés seulement sur les nœuds étiquetés, ADR-08)
  extraire : ne garde que certains documents d'un manifeste : rendu.py extraire [--kind K] [--sauf-kind K] [--nom N]
             (remplace un découpage par expression régulière, qui prendrait « ClusterRole » pour « Cluster »)
"""

import re
import sys

import yaml

GENRES = ("objets", "postgres", "mariadb", "blocs")


def selecteur(genre):
    return {f"souverain.internal/donnees-{genre}": "true"}


def rendre_documents(docs, genre, repliques, volume, facteur=None):
    """facteur : facteur de réplication de Garage si différent du nombre d'instances (grille étendue : plus d'instances que de copies)."""
    sortie = []
    for d in docs:
        if not isinstance(d, dict):
            continue
        kind = d.get("kind")
        nom = d.get("metadata", {}).get("name")
        spec = d.get("spec", {})
        if genre == "objets":
            if kind == "StatefulSet" and nom == "garage":
                spec["replicas"] = repliques
                pod = spec["template"]["spec"]
                pod.setdefault("nodeSelector", {}).update(selecteur(genre))
                for c in pod.get("containers", []):
                    if c.get("imagePullPolicy") == "Never":
                        c["imagePullPolicy"] = "IfNotPresent"
                if volume:
                    for v in spec.get("volumeClaimTemplates", []):
                        v["spec"]["resources"]["requests"]["storage"] = volume
            elif kind == "ConfigMap" and nom == "garage-config":
                t = d["data"]["garage.toml"]
                t2 = re.sub(r"(?m)^replication_factor = \d+$", f"replication_factor = {facteur or repliques}", t)
                if t2 == t and f"replication_factor = {facteur or repliques}" not in t:
                    raise SystemExit("garage.toml : replication_factor introuvable (manifeste modifié ?)")
                d["data"]["garage.toml"] = t2
        elif genre == "postgres":
            if kind == "Cluster" and str(d.get("apiVersion", "")).startswith("postgresql.cnpg.io/"):
                spec["instances"] = repliques
                spec.setdefault("affinity", {}).setdefault("nodeSelector", {}).update(selecteur(genre))
                if volume:
                    spec.setdefault("storage", {})["size"] = volume
        elif genre == "mariadb":
            if kind == "MariaDB":
                spec["replicas"] = repliques
                spec.setdefault("nodeSelector", {}).update(selecteur(genre))
                if volume:
                    spec.setdefault("storage", {})["size"] = volume
        elif genre == "blocs":
            if kind == "ConfigMap" and nom == "longhorn-default-setting":
                t = d["data"]["default-setting.yaml"]
                ajout = 'create-default-disk-labeled-nodes: "true"'
                if ajout not in t:
                    d["data"]["default-setting.yaml"] = t.rstrip("\n") + "\n" + ajout
        sortie.append(d)
    return sortie


def extraire(argv):
    kind = sauf = nom = None
    i = 2
    while i < len(argv):
        if argv[i] == "--kind":
            kind = argv[i + 1]
        elif argv[i] == "--sauf-kind":
            sauf = argv[i + 1]
        elif argv[i] == "--nom":
            nom = argv[i + 1]
        else:
            print(f"argument inconnu : {argv[i]}", file=sys.stderr)
            return 2
        i += 2
    gardes = [
        d
        for d in yaml.safe_load_all(sys.stdin.read())
        if isinstance(d, dict)
        and (kind is None or d.get("kind") == kind)
        and (sauf is None or d.get("kind") != sauf)
        and (nom is None or d.get("metadata", {}).get("name") == nom)
    ]
    if not gardes:
        print("aucun document ne correspond", file=sys.stderr)
        return 1
    yaml.safe_dump_all(gardes, sys.stdout, sort_keys=False, default_flow_style=False, allow_unicode=True, width=1000)
    return 0


def main(argv):
    if len(argv) >= 2 and argv[1] == "extraire":
        return extraire(argv)
    if len(argv) < 2 or argv[1] not in GENRES:
        print(__doc__, file=sys.stderr)
        return 2
    genre = argv[1]
    repliques, volume, facteur = 3, "", None
    i = 2
    while i < len(argv):
        if argv[i] == "--repliques":
            repliques = int(argv[i + 1])
        elif argv[i] == "--volume":
            volume = argv[i + 1]
        elif argv[i] == "--facteur":
            facteur = int(argv[i + 1])
        else:
            print(f"argument inconnu : {argv[i]}", file=sys.stderr)
            return 2
        i += 2
    docs = list(yaml.safe_load_all(sys.stdin.read()))
    rendu = rendre_documents(docs, genre, repliques, volume, facteur)
    if not rendu:
        print("manifeste vide", file=sys.stderr)
        return 1
    yaml.safe_dump_all(rendu, sys.stdout, sort_keys=False, default_flow_style=False, allow_unicode=True, width=1000)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
