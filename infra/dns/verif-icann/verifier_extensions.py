#!/usr/bin/env python3
"""Contrôle DNS-02 / DNS-17 : collisions des extensions SouverainNet avec la racine publique.

Sources officielles :
  - IANA, extensions déléguées : https://data.iana.org/TLD/tlds-alpha-by-domain.txt
  - ICANN, candidatures du cycle 2026 (API du site APS) : https://newgtldprogram-aps.icann.org/aps/applications

Usage : verifier_extensions.py --extensions bni,afriq,... [--archive DOSSIER] [--hors-ligne DOSSIER]
Code retour : 0 aucune collision exacte, 1 collision exacte, 2 source illisible.
Une variante à une lettre n'est pas une collision : elle est signalée pour la charte (DNS-18 a).
"""
import argparse
import datetime
import gzip
import hashlib
import json
import pathlib
import sys
import urllib.request

IANA = 'https://data.iana.org/TLD/tlds-alpha-by-domain.txt'
APS = 'https://newgtldprogram-aps.icann.org/aps/applications'
TAILLE_PAGE = 100


def telecharger(url, corps=None):
    req = urllib.request.Request(url, data=corps, headers={'Content-Type': 'application/json'} if corps else {})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


def candidatures_icann():
    toutes, page, total = [], 0, None
    while True:
        corps = json.dumps({'searchAndFilter': {}, 'sort': {'field': 'primaryString', 'direction': 'ASC'},
                            'pagination': {'pageSize': TAILLE_PAGE, 'pageNum': page}}).encode()
        d = json.loads(telecharger(APS, corps))
        total = d['totalApplications']
        if not d['applications']:
            break
        toutes += d['applications']
        page += 1
    if len(toutes) != total or len({a['applicationHumanReadableId'] for a in toutes}) != total:
        raise ValueError(f'liste ICANN incomplète : {len(toutes)} reçues pour {total} annoncées')
    return toutes


def levenshtein(a, b):
    prec = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        cour = [i]
        for j, y in enumerate(b, 1):
            cour.append(min(prec[j] + 1, cour[j - 1] + 1, prec[j - 1] + (x != y)))
        prec = cour
    return prec[-1]


def analyser(extensions, deleguees, candidatures):
    chaines = {}
    for a in candidatures:
        etiquettes = [a['primaryString']['aLabel']] + [v.get('aLabel', '') for v in a.get('variants') or [] if isinstance(v, dict)]
        for e in filter(None, etiquettes):
            chaines.setdefault(e.lower(), []).append({'id': a['applicationHumanReadableId'], 'organisation': a['organizationName'],
                                                      'statut': a['applicationStatus']})
    resultat = []
    for ext in extensions:
        actives = [c for c in chaines.get(ext, []) if c['statut'] not in ('Withdrawn', 'Deactivated')]
        voisines = sorted({c for c in list(chaines) + list(deleguees) if c != ext and levenshtein(c, ext) == 1})
        resultat.append({'extension': ext, 'deleguee': ext in deleguees, 'candidatures_actives': actives,
                         'candidatures_closes': [c for c in chaines.get(ext, []) if c not in actives],
                         'voisines_a_une_lettre': voisines,
                         'collision': ext in deleguees or bool(actives)})
    return resultat


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--extensions', required=True)
    p.add_argument('--archive', help='dossier où archiver les sources brutes et le rapport')
    p.add_argument('--hors-ligne', help='dossier d’une archive précédente à réanalyser sans réseau')
    o = p.parse_args()
    extensions = [e.strip().lower().lstrip('.') for e in o.extensions.split(',') if e.strip()]
    try:
        if o.hors_ligne:
            src = pathlib.Path(o.hors_ligne)
            iana = gzip.decompress((src / 'iana_tlds.txt.gz').read_bytes())
            cands = json.loads(gzip.decompress((src / 'icann_candidatures.json.gz').read_bytes()))
        else:
            iana = telecharger(IANA)
            cands = candidatures_icann()
    except Exception as e:  # source illisible : on ne conclut rien
        print(f'SOURCE ILLISIBLE : {e}', file=sys.stderr)
        return 2
    lignes = iana.decode().splitlines()
    deleguees = {l.strip().lower() for l in lignes if l and not l.startswith('#')}
    rapport = {
        'date_utc': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'),
        'iana_version': lignes[0], 'iana_sha256': hashlib.sha256(iana).hexdigest(), 'iana_nombre': len(deleguees),
        'icann_candidatures': len(cands),
        'icann_sha256': hashlib.sha256(json.dumps(cands, sort_keys=True, ensure_ascii=False).encode()).hexdigest(),
        'resultats': analyser(extensions, deleguees, cands),
    }
    if o.archive and not o.hors_ligne:
        d = pathlib.Path(o.archive)
        d.mkdir(parents=True, exist_ok=True)
        (d / 'iana_tlds.txt.gz').write_bytes(gzip.compress(iana, mtime=0))
        (d / 'icann_candidatures.json.gz').write_bytes(
            gzip.compress(json.dumps(cands, sort_keys=True, ensure_ascii=False).encode(), mtime=0))
        (d / 'rapport.json').write_text(json.dumps(rapport, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    for r in rapport['resultats']:
        etat = 'COLLISION' if r['collision'] else 'libre'
        print(f".{r['extension']:<10} {etat:<9} déléguée={r['deleguee']} actives={[c['id'] for c in r['candidatures_actives']]} "
              f"voisines={r['voisines_a_une_lettre']}")
    print(f"IANA {rapport['iana_version']} ({rapport['iana_nombre']}) | ICANN {rapport['icann_candidatures']} candidatures")
    return 1 if any(r['collision'] for r in rapport['resultats']) else 0


if __name__ == '__main__':
    sys.exit(main())
