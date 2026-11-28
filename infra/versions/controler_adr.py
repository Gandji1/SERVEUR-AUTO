#!/usr/bin/env python3
"""ENG-01 / E-33 : chaque composant de versions.lock renvoie à un ADR existant.

Un ADR existe s'il figure au tableau du §6.3 du TDR (ADR-01 à ADR-36) ou dans docs/adr/ADR-NN-*.md.
Un ADR remplacé (champ « Remplacé par ») ne peut plus être cité. Code retour 0 conforme, 1 sinon.
"""
import pathlib
import re
import sys

RACINE = pathlib.Path(__file__).resolve().parents[2]


def adr_du_tdr():
    texte = (RACINE / 'docs/tdr/SouverainNet_TDR_v2.1.md').read_text(encoding='utf-8')
    return set(re.findall(r'^\| (ADR-\d\d) \|', texte, re.M))


def adr_du_depot():
    trouves, remplaces = set(), set()
    for f in sorted((RACINE / 'docs/adr').glob('ADR-[0-9][0-9]-*.md')):
        ident = f.name[:6]
        if ident in trouves:
            raise SystemExit(f'ÉCHEC ADR en double : {ident}')
        trouves.add(ident)
        texte = f.read_text(encoding='utf-8')
        if not re.search(r'^Statut ?: ?(accepté|proposé)', texte, re.M):
            raise SystemExit(f'ÉCHEC {f.name} : ligne « Statut : accepté|proposé » absente')
        remplaces |= set(re.findall(r'^Remplace ?: ?(ADR-\d\d)', texte, re.M))
    return trouves, remplaces


def composants():
    section, adr, sections = None, {}, []
    for ligne in (RACINE / 'versions.lock').read_text(encoding='utf-8').splitlines():
        if m := re.match(r'^\[([^\]]+)\]$', ligne):
            section = m.group(1)
            sections.append(section)
        elif section and (m := re.match(r'^adr = (\S+)$', ligne)):
            adr[section] = m.group(1)
        elif section and ligne.startswith('version = NON RELEVÉ'):
            raise SystemExit(f'ÉCHEC versions.lock : {section} non relevé')
    for sans in [x for x in sections if x not in adr]:
        adr[sans] = 'AUCUN'
    return adr


def main():
    tdr = adr_du_tdr()
    depot, remplaces = adr_du_depot()
    connus = (tdr | depot) - remplaces
    erreurs = [f'{c} : {a} inconnu ou remplacé' for c, a in sorted(composants().items()) if a not in connus]
    for e in erreurs:
        print('ÉCHEC', e)
    print(f'adr-versions : {len(composants())} composants, {len(connus)} ADR en vigueur, anomalies : {len(erreurs)}')
    return 1 if erreurs else 0


if __name__ == '__main__':
    sys.exit(main())
