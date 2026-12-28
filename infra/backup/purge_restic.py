#!/usr/bin/env python3
"""Purge d'un dépôt restic, exécutée UNIQUEMENT sur le site de sauvegarde (BAK-05, E-25 §3).

Pourquoi pas `restic forget --keep-*` : ces règles se fondent sur la date DÉCLARÉE de l'instantané, que la grappe
(compromise) choisit à sa guise (`restic backup --time`). Quelques instantanés « futurs » suffisent alors à faire
effacer les vrais. Ici la décision se fonde sur l'heure d'ARRIVÉE de l'instantané sur le site (date de modification
du fichier `snapshots/<id>` que le serveur en ajout seul a écrit, d'après l'horloge de ce site), jamais sur sa date
déclarée. Le dernier instantané reçu de chaque flux (hôte, chemins, étiquettes) n'est jamais retiré.

Le binaire restic est celui du site de sauvegarde (variables RESTIC_* de son environnement) ; la grappe n'a aucun
accès à ce programme ni à ce disque. Usage :
  purge_restic.py --depot /srv/sauvegarde/restic/flux --retention-jours 86 [--maintenant ISO8601] [--sec]
"""
import argparse
import datetime
import json
import os
import shlex
import subprocess
import sys


def instantanes(restic):
    sortie = subprocess.run(restic + ['snapshots', '--json'], check=True, capture_output=True, text=True).stdout
    return json.loads(sortie)


def a_purger(liste, arrivees, limite):
    """Identifiants à retirer : arrivés avant `limite` (horloge du site), hors dernier arrivé de chaque flux."""
    flux = {}
    for s in liste:
        cle = (s.get('hostname'), tuple(s.get('paths') or []), tuple(sorted(s.get('tags') or [])))
        flux.setdefault(cle, []).append(s['id'])
    gardes = set()
    for ids in flux.values():
        ids_connus = [i for i in ids if i in arrivees]
        if ids_connus:
            gardes.add(max(ids_connus, key=lambda i: arrivees[i]))
    return sorted(s['id'] for s in liste if s['id'] in arrivees and arrivees[s['id']] < limite and s['id'] not in gardes)


def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument('--depot', required=True, help='dossier local du dépôt restic (lecture des dates d\'arrivée)')
    p.add_argument('--restic', default='restic', help='commande restic (préfixe), ex. "restic" ou "docker exec -i site restic"')
    p.add_argument('--retention-jours', type=int, required=True, help='durée de conservation depuis l\'arrivée (E-25 : 86 j)')
    p.add_argument('--maintenant', help='heure du site (ISO 8601 UTC), pour les essais ; défaut : horloge du site')
    p.add_argument('--sec', action='store_true', help='n\'efface rien : affiche ce qui serait retiré')
    a = p.parse_args(argv)
    if a.retention_jours < 1:
        print('rétention invalide', file=sys.stderr)
        return 2
    maintenant = (
        datetime.datetime.fromisoformat(a.maintenant.replace('Z', '+00:00')).timestamp()
        if a.maintenant else datetime.datetime.now(datetime.timezone.utc).timestamp())
    limite = maintenant - a.retention_jours * 86400
    restic = shlex.split(a.restic)
    dossier = os.path.join(a.depot, 'snapshots')
    arrivees = {}
    for racine, _, fichiers in os.walk(dossier):
        for f in fichiers:
            arrivees[f] = os.stat(os.path.join(racine, f)).st_mtime
    ids = a_purger(instantanes(restic), arrivees, limite)
    print(json.dumps({'a_purger': [i[:8] for i in ids], 'sec': a.sec}))
    if ids and not a.sec:
        subprocess.run(restic + ['forget', '--prune'] + ids, check=True, capture_output=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
