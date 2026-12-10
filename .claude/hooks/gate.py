#!/usr/bin/env python3
"""Stop : empêche de conclure tant que « make verifier » échoue.
Claude Code lève le blocage après plusieurs refus consécutifs sans action :
la porte faisant foi reste celle de l'intégration continue."""
import os, subprocess, sys

racine = os.environ.get('CLAUDE_PROJECT_DIR') or '.'
try:
    r = subprocess.run(['make', '-s', 'verifier'], cwd=racine, capture_output=True, text=True, timeout=3600)
except Exception as e:
    print(f'Vérification impossible : {e}', file=sys.stderr)
    sys.exit(2)
if r.returncode:
    print('Vérification en échec :\n' + (r.stdout + r.stderr)[-4000:], file=sys.stderr)
    sys.exit(2)
