#!/usr/bin/env python3
"""Porte de traçabilité. Code retour 0 = conforme, 1 = non conforme.
Usage : python3 tools/trace.py [--porte L2]
Limite : citer un identifiant dans un test ne prouve pas que le test le vérifie ;
cette preuve relève du sous-agent « verificateur » et de la relecture humaine."""
import argparse, csv, hashlib, pathlib, re, sys

RACINE = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(RACINE / 'tools'))
from reqlib import parse  # noqa: E402

STATUTS = {'a_faire', 'en_cours', 'fait', 'derogation'}
INTERDITS = re.compile(r'\.only\(|\.skip\(|\bxit\(|\bxdescribe\(|\bt\.Skip(f|Now)?\(|@pytest\.mark\.skip|@unittest\.skip')

def lire(nom):
    with open(RACINE / 'plan' / nom, newline='', encoding='utf-8') as f:
        return list(csv.DictReader(f))

def champ(texte, nom):
    m = re.search(rf'^{nom}[ \t]*:[ \t]*(\S.*)$', texte, re.M)
    return bool(m)

def controler(porte=None):
    err = []
    tdr = RACINE / 'docs/tdr/SouverainNet_TDR_v2.1.md'
    attendu = (RACINE / 'plan/tdr.sha256').read_text().split()[0]
    if hashlib.sha256(tdr.read_bytes()).hexdigest() != attendu:
        err.append('TDR modifié sans régénération approuvée de la matrice (plan/tdr.sha256)')
    defs, _ = parse(tdr.read_text(encoding='utf-8'))
    ex = {r['id']: r for r in lire('exigences.csv')}
    tickets = {r['ticket'] for r in lire('tickets.csv')}
    lignes = lire('statut.csv')
    statut = {r['id']: r['statut'] for r in lignes}
    if len(statut) != len(lignes):
        err.append('statut.csv : identifiant en double')
    for nom, ens in (('exigences.csv', set(ex)), ('statut.csv', set(statut))):
        for i in sorted(set(defs) - ens):
            err.append(f'{nom} : exigence absente {i}')
        for i in sorted(ens - set(defs)):
            err.append(f'{nom} : identifiant inconnu {i}')
    tests = {}
    base = RACINE / 'tests'
    for p in base.rglob('*'):
        if p.is_file() and 'kit' not in p.relative_to(base).parts and '__pycache__' not in p.parts:
            t = p.read_text(encoding='utf-8', errors='ignore')
            tests[p] = set(re.findall(r'\b[A-Z]{3}-\d\d\b', t))
            if INTERDITS.search(t):
                err.append(f'test ignoré ou exclusif interdit : {p.relative_to(RACINE)}')
    cites = set().union(*tests.values()) if tests else set()
    for i, s in sorted(statut.items()):
        if i not in ex:
            continue
        r = ex[i]
        if r['ticket'] not in tickets:
            err.append(f'{i} : ticket inconnu {r["ticket"]}')
        if s not in STATUTS:
            err.append(f'{i} : statut invalide « {s} »')
            continue
        preuve = RACINE / 'preuves' / f'{i}.md'
        texte = preuve.read_text(encoding='utf-8') if preuve.exists() else ''
        if s == 'fait':
            if r['methode'] == 'T' and i not in cites:
                err.append(f'{i} : déclarée faite sans test qui la cite')
            if r['methode'] != 'T' and not (champ(texte, 'Résultat') and champ(texte, 'Validé par')):
                err.append(f'{i} : preuve incomplète (preuves/{i}.md : « Résultat : », « Validé par : »)')
        if s == 'derogation':
            if i.startswith('INV-'):
                err.append(f'{i} : un invariant n\'admet aucune dérogation')
            elif not champ(texte, 'Dérogation signée par'):
                err.append(f'{i} : dérogation non signée')
        if porte and int(r['lot'][1:]) <= int(porte[1:]) and s not in ('fait', 'derogation'):
            err.append(f'porte {porte} : {i} ({r["ticket"]}) non terminée')
    return err, statut

def main():
    a = argparse.ArgumentParser()
    a.add_argument('--porte', choices=[f'L{i}' for i in range(8)])
    o = a.parse_args()
    err, statut = controler(o.porte)
    for e in err[:60]:
        print('ÉCHEC', e)
    if len(err) > 60:
        print(f'... et {len(err) - 60} autres')
    faits = sum(s == 'fait' for s in statut.values())
    print(f'exigences : {len(statut)} | faites : {faits} | anomalies : {len(err)}')
    return 1 if err else 0

if __name__ == '__main__':
    sys.exit(main())
