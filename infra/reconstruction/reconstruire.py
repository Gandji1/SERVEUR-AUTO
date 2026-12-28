#!/usr/bin/env python3
"""Reconstruction d'une machine vierge à partir d'un lot signé et d'une sauvegarde, sans réseau externe (AUT-13, OBS-08, TST-33).

Étapes chronométrées (rapport JSON) :
  1. reseau      aucune interface hors loopback ni route par défaut (sauf --autoriser-reseau-interne : miroirs OBS-07)
  2. lot         signature + empreintes + application domaine par domaine (lot.py), AVANT toute lecture de la sauvegarde
  3. sauvegarde  `restic check` puis `restic restore --verify` avec le restic DU LOT (outils/restic), dépôt local
  4. controle    chaque fichier restauré recomparé à la liste sha256sum portée par la sauvegarde elle-même
Aucun accès réseau dans ce programme : ni bibliothèque réseau, ni téléchargement, ni mise à jour de paquet.
Le budget de 24 h (TDR §3.2, TST-33) est appliqué au temps mesuré ; hors matériel réel il ne prouve rien du temps réel.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lot as lotmod  # noqa: E402
from lot import ErreurLot, sha256_fichier  # noqa: E402

BUDGET_24H = 24 * 3600


def interfaces_externes():
    """Interfaces actives autres que loopback, plus l'existence d'une route par défaut."""
    actives = []
    base = '/sys/class/net'
    if os.path.isdir(base):
        for n in sorted(os.listdir(base)):
            if n == 'lo':
                continue
            try:
                etat = open(os.path.join(base, n, 'operstate')).read().strip()
            except OSError:
                etat = 'inconnu'
            if etat != 'down':
                actives.append(n)
    defaut = False
    try:
        for ligne in open('/proc/net/route').read().splitlines()[1:]:
            c = ligne.split()
            if len(c) > 1 and c[1] == '00000000':
                defaut = True
    except OSError:
        pass
    return actives, defaut


def etape(rapport, nom, fn):
    t0 = time.monotonic()
    try:
        return fn()
    finally:
        rapport['etapes'].append({'etape': nom, 'secondes': round(time.monotonic() - t0, 3)})


def controler(cible, liste):
    chemin = os.path.join(cible, liste)
    if not os.path.isfile(chemin):
        raise ErreurLot('CONTROLE_ABSENT', f'{liste} absent de la sauvegarde restaurée')
    n = 0
    for ligne in open(chemin, encoding='utf-8').read().splitlines():
        if not ligne.strip():
            continue
        h, _, rel = ligne.partition('  ')
        lotmod._chemin_sur(rel)
        p = os.path.join(cible, rel)
        if not os.path.isfile(p) or sha256_fichier(p) != h:
            raise ErreurLot('DONNEES_NON_CONFORMES', f'{rel} restauré ne correspond pas à la liste de contrôle')
        n += 1
    if n == 0:
        raise ErreurLot('DONNEES_NON_CONFORMES', 'liste de contrôle vide')
    return n


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument('--lot', required=True)
    p.add_argument('--cle', required=True, help='clé publique cosign du MOA, portée par le support d\'installation')
    p.add_argument('--racine', required=True)
    p.add_argument('--etat', required=True)
    p.add_argument('--depot', required=True, help='dépôt restic LOCAL (copie déconnectée, BAK-05)')
    p.add_argument('--mot-de-passe-fichier', required=True)
    p.add_argument('--cible', required=True, help='dossier où restaurer la sauvegarde')
    p.add_argument('--controle', default='SHA256SUMS')
    p.add_argument('--instantane', default='latest')
    p.add_argument('--chemin-sauvegarde', required=True, help='chemin sauvegardé dans l\'instantané (restic restore <instantané>:<chemin>)')
    p.add_argument('--rapport', required=True)
    p.add_argument('--budget-secondes', type=int, default=BUDGET_24H)
    p.add_argument('--autoriser-reseau-interne', action='store_true')
    p.add_argument('--banc', default='conteneur-sans-reseau')
    n = p.parse_args(argv)
    rapport = {'machine': 'vierge', 'banc': n.banc, 'etapes': [], 'statut': 'non_conforme', 'reseau_externe': None}
    debut = time.monotonic()
    code = 0
    try:
        def reseau():
            actives, defaut = interfaces_externes()
            rapport['interfaces'] = actives
            rapport['reseau_externe'] = bool(defaut) if n.autoriser_reseau_interne else bool(actives or defaut)
            if not n.autoriser_reseau_interne and (actives or defaut):
                raise ErreurLot('RESEAU_PRESENT', 'interfaces actives ' + ','.join(actives) + (' et route par défaut' if defaut else ''))
            if n.autoriser_reseau_interne and defaut:
                raise ErreurLot('ROUTE_PAR_DEFAUT', 'une route par défaut mène hors des miroirs internes')

        etape(rapport, 'reseau', reseau)

        def appliquer():
            m, h = lotmod.verifier(n.lot, n.cle)
            rapport['lot_empreinte'] = h
            rapport['lot_version'] = m['version']
            rapport['lot_sequence'] = m['sequence']
            res = lotmod.appliquer(n.lot, n.cle, n.racine, n.etat)
            return m, res

        m, res = etape(rapport, 'lot', appliquer)
        rapport['domaines'] = res['domaines']
        restic = os.path.join(n.racine, m['domaines'][0], 'outils', 'restic')
        if not os.access(restic, os.X_OK):
            raise ErreurLot('RESTIC_ABSENT', 'outils/restic du lot absent ou non exécutable')

        def restaurer():
            env = {'PATH': '/usr/bin:/bin', 'RESTIC_REPOSITORY': n.depot, 'RESTIC_PASSWORD_FILE': n.mot_de_passe_fichier,
                   'RESTIC_CACHE_DIR': tempfile.mkdtemp(prefix='restic-cache-'), 'HOME': '/tmp'}
            os.makedirs(n.cible, exist_ok=True)
            # --no-lock : la copie déconnectée est montée en lecture seule, on n'y écrit rien.
            for cmd in ([restic, 'check', '--no-lock'], [restic, 'restore', f'{n.instantane}:{n.chemin_sauvegarde}', '--no-lock', '--target', n.cible, '--verify']):
                try:
                    r = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=n.budget_secondes or None)
                except subprocess.TimeoutExpired:
                    raise ErreurLot('BUDGET_DEPASSE', f'{cmd[1]} dépasse {n.budget_secondes} s')
                if r.returncode != 0:
                    raise ErreurLot('SAUVEGARDE_ILLISIBLE', f'{" ".join(cmd[1:2])} : {r.stderr.strip()[-300:]}')

        etape(rapport, 'sauvegarde', restaurer)
        rapport['fichiers_controles'] = etape(rapport, 'controle', lambda: controler(n.cible, n.controle))
        rapport['duree_secondes'] = round(time.monotonic() - debut, 3)
        if rapport['duree_secondes'] > n.budget_secondes:
            raise ErreurLot('BUDGET_DEPASSE', f'{rapport["duree_secondes"]} s > {n.budget_secondes} s')
        rapport['statut'] = 'conforme'
    except ErreurLot as err:
        rapport['refus'] = err.code
        rapport['message'] = err.message
        code = 2
    rapport.setdefault('duree_secondes', round(time.monotonic() - debut, 3))
    rapport['budget_secondes'] = n.budget_secondes
    with open(n.rapport, 'w', encoding='utf-8') as f:
        f.write(json.dumps(rapport, sort_keys=True, indent=2, ensure_ascii=False) + '\n')
    print(json.dumps({'statut': rapport['statut'], 'refus': rapport.get('refus')}, ensure_ascii=False))
    return code


if __name__ == '__main__':
    sys.exit(main())
