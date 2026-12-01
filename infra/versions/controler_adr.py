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


def versions_lock():
    sections, courante = {}, None
    for ligne in (RACINE / 'versions.lock').read_text(encoding='utf-8').splitlines():
        if m := re.match(r'^\[([^\]]+)\]$', ligne):
            courante = sections.setdefault(m.group(1), {})
        elif courante is not None and (m := re.match(r'^(\w+) = (.*)$', ligne)):
            courante[m.group(1)] = m.group(2)
    return sections


def promesses():
    """E-33 / T1-05 : tout ADR qui annonce une version figée a sa section, ou un renvoi explicite."""
    erreurs, sections = [], versions_lock()
    cites = {v.get('adr') for v in sections.values()}
    renvois = {}
    for ligne in (RACINE / 'infra/versions/renvois.txt').read_text(encoding='utf-8').splitlines():
        if ligne.strip() and not ligne.startswith('#'):
            adr, _, cible = (x.strip() for x in ligne.partition('='))
            renvois[adr] = cible
    plan = (RACINE / 'docs/PLAN_EXECUTION.md').read_text(encoding='utf-8')
    for f in sorted((RACINE / 'docs/adr').glob('ADR-[0-9][0-9]-*.md')):
        ident = f.name[:6]
        if 'figée dans `versions.lock`' not in f.read_text(encoding='utf-8'):
            continue
        cible = renvois.get(ident)
        if ident in cites:
            if cible is not None:
                erreurs.append(f'{ident} : section présente, renvoi périmé à retirer de renvois.txt')
        elif cible is None:
            erreurs.append(f'{ident} : version annoncée figée, absente de versions.lock et sans renvoi')
        elif m := re.fullmatch(r'à figer (T\d-\d\d)', cible):
            if f'**{m.group(1)}**' not in plan:
                erreurs.append(f'{ident} : ticket {m.group(1)} inconnu du plan')
        elif cible.startswith('fichier:'):
            if not (RACINE / cible[len('fichier:'):]).is_file():
                erreurs.append(f'{ident} : fichier {cible} absent')
        elif cible not in sections:
            erreurs.append(f'{ident} : section {cible} absente de versions.lock')
    # Une seule source de vérité : les outils téléchargés par Makefile.projet ont la version de versions.lock.
    make = (RACINE / 'Makefile.projet').read_text(encoding='utf-8')
    for outil in ('sops', 'age'):
        m = re.search(rf'^{outil.upper()}_VERSION := (\S+)$', make, re.M)
        h = re.search(rf'^{outil.upper()}_SHA256 := (\S+)$', make, re.M)
        lock = sections.get(outil, {})
        if m is None or h is None or lock.get('version') != m.group(1) or lock.get('empreinte') != f'sha256:{h.group(1)}':
            erreurs.append(f'{outil} : Makefile.projet et versions.lock divergent')
    return erreurs


def main():
    tdr = adr_du_tdr()
    depot, remplaces = adr_du_depot()
    connus = (tdr | depot) - remplaces
    erreurs = [f'{c} : {a} inconnu ou remplacé' for c, a in sorted(composants().items()) if a not in connus]
    erreurs += promesses()
    for e in erreurs:
        print('ÉCHEC', e)
    print(f'adr-versions : {len(composants())} composants, {len(connus)} ADR en vigueur, anomalies : {len(erreurs)}')
    return 1 if erreurs else 0


if __name__ == '__main__':
    sys.exit(main())
