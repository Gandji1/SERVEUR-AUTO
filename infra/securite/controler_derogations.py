#!/usr/bin/env python3
"""SEC-05 : toute dérogation d'osv-scanner.toml est datée (ignoreUntil, au plus 180 jours) et motivée.

Usage : controler_derogations.py [chemin de osv-scanner.toml]. Code retour 0 conforme, 1 sinon.
"""
import datetime
import pathlib
import sys
import tomllib

MAX_JOURS = 180


def main():
    chemin = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parents[2] / 'osv-scanner.toml')
    config = tomllib.loads(chemin.read_text(encoding='utf-8'))
    maintenant = datetime.datetime.now(datetime.timezone.utc)
    erreurs = []
    for d in config.get('IgnoredVulns', []):
        ident = d.get('id', '?')
        fin = d.get('ignoreUntil')
        if not isinstance(fin, datetime.datetime):
            erreurs.append(f'{ident} : dérogation sans date d\'expiration (ignoreUntil)')
        elif (fin.replace(tzinfo=fin.tzinfo or datetime.timezone.utc) - maintenant).days > MAX_JOURS:
            erreurs.append(f'{ident} : dérogation au-delà de {MAX_JOURS} jours')
        if len(str(d.get('reason', '')).strip()) < 10:
            erreurs.append(f'{ident} : motif absent ou trop court')
    for e in erreurs:
        print('ÉCHEC', e)
    print(f"dérogations : {len(config.get('IgnoredVulns', []))}, anomalies : {len(erreurs)}")
    return 1 if erreurs else 0


if __name__ == '__main__':
    sys.exit(main())
