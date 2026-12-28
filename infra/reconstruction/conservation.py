#!/usr/bin/env python3
"""Conservation hors ligne du lot de reconstruction et des parts de Shamir, en deux lieux, vérifiée chaque trimestre (BAK-10).

Le registre (JSON) ne porte JAMAIS une part : seulement son empreinte sha256 (CNT-02). Il liste, par lieu, le support du lot et les
fichiers de parts. Le contrôle : au moins deux lieux distincts ; dans chaque lieu, le lot passe la vérification complète (signature,
empreintes) et porte la MÊME empreinte de manifeste que l'autre lieu ; chaque part présente est conforme à l'empreinte du registre ;
la dernière vérification date de moins d'un trimestre (92 jours : lecture de « chaque trimestre », à confirmer par le MOA).
Aucun accès réseau. Rend 0 si conforme, 2 sinon (liste des écarts en JSON).
"""
import argparse
import datetime
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lot as lotmod  # noqa: E402

TRIMESTRE_JOURS = 92


def controler(registre, cle, maintenant):
    ecarts = []
    lieux = registre.get('lieux', [])
    if len({x.get('nom') for x in lieux}) < 2:
        ecarts.append({'code': 'DEUX_LIEUX_REQUIS', 'detail': 'moins de deux lieux distincts'})
    empreintes = {}
    for x in lieux:
        nom = x.get('nom', '?')
        try:
            _, h = lotmod.verifier(x['lot'], cle)
            empreintes[nom] = h
        except lotmod.ErreurLot as e:
            ecarts.append({'code': 'LOT_NON_CONFORME', 'lieu': nom, 'detail': e.code})
        except (KeyError, OSError):
            ecarts.append({'code': 'LOT_ILLISIBLE', 'lieu': nom})
        for part in x.get('parts', []):
            try:
                ok = lotmod.sha256_fichier(part['fichier']) == part['sha256']
            except OSError:
                ok = False
            if not ok:
                ecarts.append({'code': 'PART_NON_CONFORME', 'lieu': nom, 'part': part.get('id')})
    if len(set(empreintes.values())) > 1:
        ecarts.append({'code': 'LOTS_DIFFERENTS', 'detail': 'les deux lieux ne portent pas le même lot'})
    attendu = registre.get('lot_empreinte')
    if attendu and any(h != attendu for h in empreintes.values()):
        ecarts.append({'code': 'LOT_NON_COURANT', 'detail': 'un lieu ne porte pas le lot de la version courante'})
    try:
        derniere = datetime.date.fromisoformat(registre['derniere_verification'])
        if (maintenant - derniere).days > TRIMESTRE_JOURS:
            ecarts.append({'code': 'VERIFICATION_ECHUE', 'detail': f'{(maintenant - derniere).days} jours'})
    except (KeyError, ValueError):
        ecarts.append({'code': 'VERIFICATION_ECHUE', 'detail': 'date de dernière vérification absente'})
    return ecarts


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument('--registre', required=True)
    p.add_argument('--cle', required=True)
    p.add_argument('--date', help='AAAA-MM-JJ (défaut : aujourd\'hui)')
    n = p.parse_args(argv)
    aujourd = datetime.date.fromisoformat(n.date) if n.date else datetime.date.today()
    ecarts = controler(json.load(open(n.registre, encoding='utf-8')), n.cle, aujourd)
    print(json.dumps({'conforme': not ecarts, 'ecarts': ecarts}, ensure_ascii=False, sort_keys=True))
    return 0 if not ecarts else 2


if __name__ == '__main__':
    sys.exit(main())
