#!/usr/bin/env python3
"""ENG-05 : génère et publie la matrice exigence → tests → statut → preuve.

Sortie : build/matrice.csv (id, lot, ticket, methode, criticite, statut, tests, preuve).
Un test « cite » une exigence quand son identifiant figure dans un fichier de tests/ (hors tests/kit),
comme pour tools/trace.py. Usage : publier_matrice.py [--sortie build/matrice.csv]
"""
import argparse
import csv
import pathlib
import re
import sys

RACINE = pathlib.Path(__file__).resolve().parents[2]
IDENT = re.compile(r'\b[A-Z]{3}-\d\d\b')


def citations():
    cites = {}
    base = RACINE / 'tests'
    for p in sorted(base.rglob('*')):
        rel = p.relative_to(base)
        if p.is_file() and 'kit' not in rel.parts and '__pycache__' not in p.parts:
            for ident in set(IDENT.findall(p.read_text(encoding='utf-8', errors='ignore'))):
                cites.setdefault(ident, []).append(str(p.relative_to(RACINE)))
    return cites


def lire(nom):
    with open(RACINE / 'plan' / nom, newline='', encoding='utf-8') as f:
        return list(csv.DictReader(f))


def main():
    a = argparse.ArgumentParser()
    a.add_argument('--sortie', default=str(RACINE / 'build/matrice.csv'))
    o = a.parse_args()
    statut = {r['id']: r['statut'] for r in lire('statut.csv')}
    cites = citations()
    sortie = pathlib.Path(o.sortie)
    sortie.parent.mkdir(parents=True, exist_ok=True)
    with open(sortie, 'w', newline='', encoding='utf-8') as f:
        w = csv.writer(f)
        w.writerow(['id', 'lot', 'ticket', 'methode', 'criticite', 'statut', 'tests', 'preuve'])
        for r in lire('exigences.csv'):
            preuve = RACINE / 'preuves' / f"{r['id']}.md"
            w.writerow([r['id'], r['lot'], r['ticket'], r['methode'], r['criticite'], statut.get(r['id'], ''),
                        ' '.join(sorted(cites.get(r['id'], []))), str(preuve.relative_to(RACINE)) if preuve.exists() else ''])
    total = len(lire('exigences.csv'))
    print(f'matrice : {sortie} — {total} exigences, {sum(1 for r in lire("exigences.csv") if r["id"] in cites)} citées')
    return 0


if __name__ == '__main__':
    sys.exit(main())
