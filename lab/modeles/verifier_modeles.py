#!/usr/bin/env python3
"""T0-05 : vérifie M1 à M6 avec TLC. Chaque modèle passe sans erreur ; chaque version sabotée
(fichier .sabote.cfg) doit produire un contre-exemple. Code retour 0 conforme, 1 sinon."""
import pathlib
import subprocess
import sys

ICI = pathlib.Path(__file__).resolve().parent
JAR = ICI.parents[1] / '.outils' / 'tla2tools-1a92ec7.jar'


def tlc(module, config):
    r = subprocess.run(['java', '-XX:+UseParallelGC', '-cp', str(JAR), 'tlc2.TLC', '-workers', '4', '-deadlock',
                        '-nowarning', '-noGenerateSpecTE', '-metadir', '/tmp/tlc-meta', '-config', config, module], cwd=ICI, capture_output=True, text=True, timeout=600)
    return r.stdout + r.stderr


def main():
    erreurs = 0
    for tla in sorted(p for p in ICI.glob('M*_*.tla') if '_TTrace_' not in p.name):
        m = tla.stem
        sortie = tlc(tla.name, f'{m}.cfg')
        ok = 'Model checking completed. No error has been found.' in sortie
        etats = next((l.split(',')[1].strip() for l in sortie.splitlines() if l.endswith('states left on queue.') and 'distinct' in l), '?')
        print(f'{m:<20} {"sans erreur" if ok else "ÉCHEC"} ({etats})')
        erreurs += not ok
        if (ICI / f'{m}.sabote.cfg').exists():
            s = tlc(tla.name, f'{m}.sabote.cfg')
            contre = 'is violated' in s or 'Temporal properties were violated' in s
            print(f'{m + " saboté":<20} {"contre-exemple trouvé" if contre else "ÉCHEC : sabotage non détecté"}')
            erreurs += not contre
        else:
            print(f'{m + " saboté":<20} ÉCHEC : configuration sabotée absente')
            erreurs += 1
    return 1 if erreurs else 0


if __name__ == '__main__':
    sys.exit(main())
