#!/usr/bin/env python3
"""PreToolUse : refuse (code 2) les actions interdites. Échoue fermé.
Filet de sécurité par motifs : la vraie frontière reste le bac à sable,
la protection de branche et l'absence d'identifiants de production."""
import json, os, re, sys

PROTEGES = ('docs/tdr/', '.claude/', 'tools/trace.py', 'tools/reqlib.py',
            'plan/exigences.csv', 'plan/tdr.sha256', 'Makefile', 'secrets/', '.env')
BASH = [
    (r'--no-verify\b', 'contournement des vérifications Git'),
    (r'\bgit\b[^|;&]*\bpush\b[^|;&]*(--force\b|--force-with-lease\b|\s-f\b)', 'poussée forcée'),
    (r'\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*\s+(/|~|\$HOME)(\s|/?\*|$)', 'suppression récursive racine'),
    (r'--context[= ]\S*prod', 'action sur la production'),
    (r'\b(ssh|scp|rsync)\b[^|;&]*\bprod[\w.-]*', 'accès à la production'),
    (r'\bdisableAllHooks\b', 'désactivation des hooks'),
]
CHEMINS = r'(docs/tdr/|\.claude/|tools/trace\.py|tools/reqlib\.py|plan/exigences\.csv|plan/tdr\.sha256|\bMakefile(?![.\w]))'
ECRITURE = r'(\btee\b|\bsed\s+-i|\bmv\b|\bcp\b|\brm\b|\btruncate\b|\bchmod\b|\bgit\s+(checkout|restore)\b)'

def refuser(motif):
    print(f'REFUSÉ par guard.py : {motif}. Signaler au MOA au lieu de contourner.', file=sys.stderr)
    sys.exit(2)

def protege(rel):
    for p in PROTEGES:
        if (p.endswith('/') and rel.startswith(p)) or rel == p or (p == '.env' and re.match(r'(.*/)?\.env(\..*)?$', rel)):
            return True
    return False

def main():
    d = json.load(sys.stdin)
    outil, entree = d['tool_name'], d['tool_input']
    racine = os.path.realpath(os.environ.get('CLAUDE_PROJECT_DIR') or d.get('cwd') or '.')
    if outil in ('Edit', 'Write', 'NotebookEdit'):
        chemin = entree.get('file_path') or entree.get('notebook_path') or ''
        rel = os.path.relpath(os.path.realpath(os.path.join(racine, chemin)), racine).replace('\\', '/')
        if rel.startswith('..'):
            refuser('écriture hors du dépôt')
        if protege(rel):
            refuser(f'chemin protégé {rel}')
        contenu = (entree.get('content') or '') + (entree.get('new_string') or '')
        if re.search(r'-----BEGIN [A-Z ]*PRIVATE KEY-----', contenu):
            refuser('clé privée dans un fichier')
    elif outil == 'Bash':
        c = entree.get('command', '')
        for motif, raison in BASH:
            if re.search(motif, c):
                refuser(raison)
        for segment in re.split(r'&&|\|\||;|\n|\|', c):
            redirige = re.search(r'>>?\s*["\']?[^\s"\'<>&]*' + CHEMINS, segment)
            if redirige or (re.search(ECRITURE, segment) and re.search(CHEMINS, segment)):
                refuser('commande modifiant un chemin protégé')

if __name__ == '__main__':
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:  # entrée illisible : refuser
        refuser(f'contrôle impossible ({type(e).__name__})')
