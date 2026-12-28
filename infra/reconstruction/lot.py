#!/usr/bin/env python3
"""Lot signé de reconstruction et de mise à jour hors ligne (AUT-13, AUT-14, ENG-13, TST-33, TST-37).

Un lot est un dossier transportable sur support déconnecté :
  manifeste.json          liste canonique des fichiers (chemin, sha256, taille), version, séquence, domaines
  manifeste.json.bundle   signature cosign du manifeste (clé du MOA ; jamais Rekor ni Fulcio, jamais Internet)
  contenu/                versions.lock, image-systeme/, images/, paquets/, outils/, procedure/
  banc.json(.bundle)      attestation signée du passage sur banc vierge (ENG-13), absente tant que le banc n'a pas passé

Garanties (chacune a une mutation dans tests/infra/reconstruction-lot.test.ts) :
  - signature vérifiée par cosign AVANT tout autre contrôle ; cosign absent = refus (jamais « ignoré ») ;
  - chaque fichier recomparé à son empreinte et à sa taille, aucun fichier hors manifeste, aucun lien, aucun chemin sorti ;
  - tout refus survient AVANT la première écriture sous --racine et --etat ;
  - un lot plus ancien que celui appliqué sur le domaine est refusé (rejeu) ; le même lot réimporté ne change rien ;
  - l'application avance un domaine de panne à la fois, contrôle la santé après chacun, et annule tout en cas d'échec ;
  - le retour arrière rend le domaine à l'état précédent (un niveau).
Aucun accès réseau : ce module n'importe aucune bibliothèque réseau (contrôlé par tests/infra/reconstruction-lot.test.ts).
"""
import argparse
import datetime
import hashlib
import json
import os
import shutil
import subprocess
import sys

CATEGORIES = ('image-systeme', 'images', 'paquets', 'outils', 'procedure')
FICHIER_LOCK = 'versions.lock'
FORMAT = 1


class ErreurLot(Exception):
    """Refus motivé ; `code` est stable (testé), jamais une exception brute."""

    def __init__(self, code, message):
        super().__init__(f'{code} : {message}')
        self.code = code
        self.message = message


def sha256_fichier(chemin):
    h = hashlib.sha256()
    with open(chemin, 'rb') as f:
        for bloc in iter(lambda: f.read(1 << 20), b''):
            h.update(bloc)
    return h.hexdigest()


def cosign():
    return os.environ.get('SOUVERAIN_COSIGN') or shutil.which('cosign') or ''


def _signer(cle_privee, fichier, bundle):
    c = cosign()
    if not c:
        raise ErreurLot('COSIGN_ABSENT', 'cosign introuvable (SOUVERAIN_COSIGN ou PATH)')
    r = subprocess.run([c, 'sign-blob', '--key', cle_privee, '--use-signing-config=false', '--tlog-upload=false',
                        '--bundle', bundle, '--yes', fichier], capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise ErreurLot('SIGNATURE_IMPOSSIBLE', r.stderr.strip()[-300:])


def _verifier_signature(cle_pub, fichier, bundle):
    c = cosign()
    if not c:
        raise ErreurLot('COSIGN_ABSENT', 'cosign introuvable : la signature ne peut pas être vérifiée, le lot est refusé')
    if not os.path.isfile(fichier) or not os.path.isfile(bundle):
        raise ErreurLot('SIGNATURE_ABSENTE', f'{os.path.basename(fichier)} ou sa signature manque')
    r = subprocess.run([c, 'verify-blob', '--key', cle_pub, '--bundle', bundle, '--insecure-ignore-tlog=true', fichier],
                       capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise ErreurLot('SIGNATURE_INVALIDE', r.stderr.strip()[-300:])


def _json_canonique(o):
    return (json.dumps(o, sort_keys=True, indent=2, ensure_ascii=False) + '\n').encode()


def _inventaire(dossier):
    """Fichiers réguliers sous `dossier` (chemin relatif en /) ; lien ou fichier spécial = refus."""
    res = {}
    for racine, dirs, fichiers in os.walk(dossier):
        for n in list(dirs) + fichiers:
            p = os.path.join(racine, n)
            if os.path.islink(p):
                raise ErreurLot('LIEN_REFUSE', f'lien symbolique dans le lot : {os.path.relpath(p, dossier)}')
        for n in fichiers:
            p = os.path.join(racine, n)
            if not os.path.isfile(p):
                raise ErreurLot('FICHIER_SPECIAL', f'fichier non régulier : {os.path.relpath(p, dossier)}')
            res[os.path.relpath(p, dossier).replace(os.sep, '/')] = p
    return res


def _chemin_sur(rel):
    if not rel or rel.startswith('/') or '\\' in rel or any(s in ('', '.', '..') for s in rel.split('/')):
        raise ErreurLot('CHEMIN_REFUSE', f'chemin non sûr dans le manifeste : {rel!r}')


def _categorie(rel):
    return FICHIER_LOCK if rel == FICHIER_LOCK else rel.split('/')[0]


def _exiger_categories(rels):
    cats = {_categorie(r) for r in rels}
    manque = [c for c in (FICHIER_LOCK, *CATEGORIES) if c not in cats]
    if manque:
        raise ErreurLot('CATEGORIE_MANQUANTE', 'le lot ne porte pas : ' + ', '.join(manque))


def fabriquer(source, sortie, version, sequence, domaines, cle_privee, cree=None):
    """Chaîne de construction (ENG-13) : copie `source` en lot, calcule le manifeste, le signe."""
    if os.path.exists(sortie) and os.listdir(sortie):
        raise ErreurLot('SORTIE_NON_VIDE', sortie)
    inv = _inventaire(source)
    _exiger_categories(inv)
    if not domaines or len(set(domaines)) != len(domaines) or any(not d.replace('-', '').isalnum() for d in domaines):
        raise ErreurLot('DOMAINES_INVALIDES', 'au moins un domaine, sans doublon, alphanumériques')
    if sequence < 1:
        raise ErreurLot('SEQUENCE_INVALIDE', 'la séquence est un entier ≥ 1')
    os.makedirs(os.path.join(sortie, 'contenu'), exist_ok=True)
    fichiers = []
    for rel in sorted(inv):
        _chemin_sur(rel)
        dest = os.path.join(sortie, 'contenu', rel)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        shutil.copy2(inv[rel], dest)
        fichiers.append({'categorie': _categorie(rel), 'chemin': rel, 'sha256': sha256_fichier(dest),
                         'taille': os.path.getsize(dest), 'executable': bool(os.stat(dest).st_mode & 0o111)})
    m = {'format': FORMAT, 'version': version, 'sequence': sequence, 'domaines': list(domaines),
         'cree': cree or datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
         'fichiers': fichiers}
    chemin = os.path.join(sortie, 'manifeste.json')
    with open(chemin, 'wb') as f:
        f.write(_json_canonique(m))
    _signer(cle_privee, chemin, chemin + '.bundle')
    return m


def verifier(lot, cle_pub):
    """Rend (manifeste, empreinte du manifeste) ou lève ErreurLot. Ne lit que le lot : aucune écriture."""
    chemin = os.path.join(lot, 'manifeste.json')
    _verifier_signature(cle_pub, chemin, chemin + '.bundle')
    brut = open(chemin, 'rb').read()
    try:
        m = json.loads(brut)
        ok = (m['format'] == FORMAT and isinstance(m['sequence'], int) and m['sequence'] >= 1
              and isinstance(m['version'], str) and isinstance(m['domaines'], list) and m['domaines']
              and all(isinstance(d, str) for d in m['domaines']) and isinstance(m['fichiers'], list))
    except (ValueError, KeyError, TypeError):
        ok = False
    if not ok:
        raise ErreurLot('MANIFESTE_INVALIDE', 'manifeste illisible ou de format inconnu')
    for d in m['domaines']:
        _chemin_sur(d)
    listes = {}
    for e in m['fichiers']:
        try:
            rel, h, t = e['chemin'], e['sha256'], e['taille']
        except (KeyError, TypeError):
            raise ErreurLot('MANIFESTE_INVALIDE', 'entrée de fichier incomplète')
        _chemin_sur(rel)
        if rel in listes:
            raise ErreurLot('MANIFESTE_INVALIDE', f'chemin en double : {rel}')
        listes[rel] = (h, t)
    _exiger_categories(listes)
    base = os.path.join(lot, 'contenu')
    reels = _inventaire(base) if os.path.isdir(base) else {}
    en_trop = sorted(set(reels) - set(listes))
    if en_trop:
        raise ErreurLot('FICHIER_NON_LISTE', 'fichier absent du manifeste : ' + ', '.join(en_trop[:3]))
    for rel, (h, t) in listes.items():
        p = reels.get(rel)
        if p is None:
            raise ErreurLot('FICHIER_ABSENT', rel)
        if os.path.getsize(p) != t or sha256_fichier(p) != h:
            raise ErreurLot('EMPREINTE_INVALIDE', f'{rel} ne correspond pas à son empreinte')
    return m, hashlib.sha256(brut).hexdigest()


# ---------------------------------------------------------------- état et application


def _etat_chemin(etat):
    return os.path.join(etat, 'etat.json')


def _lire_etat(etat):
    try:
        with open(_etat_chemin(etat), encoding='utf-8') as f:
            return json.load(f)
    except FileNotFoundError:
        return {'domaines': {}, 'precedent': {}}


def _ecrire_etat(etat, e):
    os.makedirs(etat, exist_ok=True)
    tmp = _etat_chemin(etat) + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write(json.dumps(e, sort_keys=True, indent=2) + '\n')
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, _etat_chemin(etat))


def _journal(etat, evenement):
    os.makedirs(etat, exist_ok=True)
    evenement['le'] = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    with open(os.path.join(etat, 'journal.jsonl'), 'a', encoding='utf-8') as f:
        f.write(json.dumps(evenement, sort_keys=True) + '\n')


def _nom_domaine(d):
    _chemin_sur(d)
    if '/' in d:
        raise ErreurLot('CHEMIN_REFUSE', f'domaine non sûr : {d!r}')


def _retirer(chemin):
    if os.path.isdir(chemin):
        shutil.rmtree(chemin)
    elif os.path.lexists(chemin):
        os.remove(chemin)


def _annuler_domaine(racine, etat, e, d):
    """Rend le domaine à son état précédent (un niveau). Rend True si quelque chose a été annulé."""
    if d not in e['precedent']:
        return False
    cible = os.path.join(racine, d)
    sauve = os.path.join(etat, 'precedent', d)
    _retirer(cible)
    meta = e['precedent'].pop(d)
    if meta is None:
        e['domaines'].pop(d, None)
    else:
        shutil.move(sauve, cible)
        e['domaines'][d] = meta
    return True


def appliquer(lot, cle_pub, racine, etat, domaines=None, sante=None):
    """Applique le lot, domaine par domaine. Vérifie TOUT avant d'écrire. Rend la liste des résultats."""
    m, empreinte = verifier(lot, cle_pub)
    choisis = list(domaines) if domaines else list(m['domaines'])
    inconnus = [d for d in choisis if d not in m['domaines']]
    if inconnus:
        raise ErreurLot('DOMAINE_INCONNU', 'hors du lot : ' + ', '.join(inconnus))
    for d in choisis:
        _nom_domaine(d)
    e = _lire_etat(etat)
    # Rejeu : décidé sur l'état lu, avant toute écriture, pour chaque domaine visé.
    a_faire = []
    resultats = []
    for d in choisis:
        cur = e['domaines'].get(d)
        if cur and cur['sequence'] > m['sequence']:
            raise ErreurLot('LOT_ANCIEN', f'{d} est en séquence {cur["sequence"]}, le lot est en séquence {m["sequence"]}')
        if cur and cur['sequence'] == m['sequence'] and cur['empreinte'] != empreinte:
            raise ErreurLot('LOT_REJOUE', f'{d} : séquence {m["sequence"]} déjà prise par un autre lot')
        if cur and cur['sequence'] == m['sequence']:
            resultats.append({'domaine': d, 'statut': 'deja_applique'})
        else:
            a_faire.append(d)
    appliques = []
    contenu = os.path.join(lot, 'contenu')
    for d in a_faire:
        cible = os.path.join(racine, d)
        attente = os.path.join(racine, f'.attente-{d}')
        os.makedirs(racine, exist_ok=True)
        _retirer(attente)
        shutil.copytree(contenu, attente, symlinks=False)
        for f in m['fichiers']:  # relecture après copie : ce qui est posé est ce qui a été vérifié
            if sha256_fichier(os.path.join(attente, f['chemin'])) != f['sha256']:
                _retirer(attente)
                raise ErreurLot('EMPREINTE_INVALIDE', f'{f["chemin"]} a changé pendant la copie')
        sauve = os.path.join(etat, 'precedent', d)
        _retirer(sauve)
        if os.path.isdir(cible):
            os.makedirs(os.path.dirname(sauve), exist_ok=True)
            shutil.move(cible, sauve)
            e['precedent'][d] = e['domaines'][d]
        else:
            e['precedent'][d] = None
        os.replace(attente, cible)
        e['domaines'][d] = {'sequence': m['sequence'], 'version': m['version'], 'empreinte': empreinte}
        _ecrire_etat(etat, e)
        appliques.append(d)
        _journal(etat, {'evenement': 'domaine_applique', 'domaine': d, 'sequence': m['sequence'], 'version': m['version']})
        if sante:
            r = subprocess.run([*sante, d, cible], capture_output=True, text=True, timeout=3600)
            if r.returncode != 0:
                for x in reversed(appliques):
                    _annuler_domaine(racine, etat, e, x)
                _ecrire_etat(etat, e)
                _journal(etat, {'evenement': 'application_annulee', 'domaine': d, 'cause': 'sante'})
                raise ErreurLot('SANTE_ECHEC', f'{d} : santé non conforme après application, tout est annulé')
        resultats.append({'domaine': d, 'statut': 'applique'})
    return {'sequence': m['sequence'], 'version': m['version'], 'empreinte': empreinte, 'domaines': resultats}


def retour_arriere(racine, etat, domaines=None):
    e = _lire_etat(etat)
    cibles = list(domaines) if domaines else sorted(e['precedent'])
    res = []
    for d in cibles:
        _nom_domaine(d)
        res.append({'domaine': d, 'statut': 'annule' if _annuler_domaine(racine, etat, e, d) else 'rien_a_annuler'})
    if any(r['statut'] == 'annule' for r in res):
        _ecrire_etat(etat, e)
        _journal(etat, {'evenement': 'retour_arriere', 'domaines': [r['domaine'] for r in res if r['statut'] == 'annule']})
    return {'domaines': res}


# ---------------------------------------------------------------- banc vierge (ENG-13)


def attester_banc(lot, cle_pub, cle_privee, rapport):
    """Publie l'attestation de banc : seulement si le rapport d'une reconstruction hors réseau prouve ce lot."""
    m, empreinte = verifier(lot, cle_pub)
    r = json.load(open(rapport, encoding='utf-8'))
    if r.get('lot_empreinte') != empreinte:
        raise ErreurLot('BANC_AUTRE_LOT', 'le rapport de banc concerne un autre lot')
    if r.get('statut') != 'conforme' or r.get('reseau_externe') is not False or r.get('machine') != 'vierge':
        raise ErreurLot('BANC_NON_PASSE', 'le banc vierge sans réseau externe n\'a pas été passé')
    att = {'lot_empreinte': empreinte, 'version': m['version'], 'sequence': m['sequence'], 'duree_secondes': r['duree_secondes'],
           'banc': r.get('banc', 'conteneur-sans-reseau')}
    chemin = os.path.join(lot, 'banc.json')
    with open(chemin, 'wb') as f:
        f.write(_json_canonique(att))
    _signer(cle_privee, chemin, chemin + '.bundle')
    return att


def verifier_publication(lot, cle_pub):
    """Un lot n'est publiable que s'il est valide ET attesté par un banc passé sur CE lot."""
    m, empreinte = verifier(lot, cle_pub)
    chemin = os.path.join(lot, 'banc.json')
    try:
        _verifier_signature(cle_pub, chemin, chemin + '.bundle')
    except ErreurLot as err:
        raise ErreurLot('BANC_NON_PASSE', f'attestation de banc absente ou invalide ({err.code})')
    att = json.load(open(chemin, encoding='utf-8'))
    if att.get('lot_empreinte') != empreinte:
        raise ErreurLot('BANC_AUTRE_LOT', 'l\'attestation concerne un autre lot')
    return m, empreinte


# ---------------------------------------------------------------- CLI


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    s = p.add_subparsers(dest='cmd', required=True)
    f = s.add_parser('fabriquer')
    f.add_argument('--source', required=True)
    f.add_argument('--sortie', required=True)
    f.add_argument('--version', required=True)
    f.add_argument('--sequence', type=int, required=True)
    f.add_argument('--domaines', required=True, help='liste séparée par des virgules, dans l\'ordre d\'application')
    f.add_argument('--cle-privee', required=True)
    v = s.add_parser('verifier')
    v.add_argument('--lot', required=True)
    v.add_argument('--cle', required=True)
    v.add_argument('--exiger-banc', action='store_true')
    a = s.add_parser('appliquer')
    a.add_argument('--lot', required=True)
    a.add_argument('--cle', required=True)
    a.add_argument('--racine', required=True)
    a.add_argument('--etat', required=True)
    a.add_argument('--domaines')
    a.add_argument('--sante', nargs='+', help='commande appelée avec <domaine> <dossier> après chaque domaine')
    r = s.add_parser('retour-arriere')
    r.add_argument('--racine', required=True)
    r.add_argument('--etat', required=True)
    r.add_argument('--domaines')
    t = s.add_parser('attester-banc')
    t.add_argument('--lot', required=True)
    t.add_argument('--cle', required=True)
    t.add_argument('--cle-privee', required=True)
    t.add_argument('--rapport', required=True)
    n = p.parse_args(argv)
    liste = lambda x: [d for d in x.split(',') if d] if x else None  # noqa: E731
    try:
        if n.cmd == 'fabriquer':
            m = fabriquer(n.source, n.sortie, n.version, n.sequence, liste(n.domaines), n.cle_privee)
            sortie = {'version': m['version'], 'sequence': m['sequence'], 'fichiers': len(m['fichiers'])}
        elif n.cmd == 'verifier':
            m, h = (verifier_publication if n.exiger_banc else verifier)(n.lot, n.cle)
            sortie = {'valide': True, 'empreinte': h, 'version': m['version'], 'sequence': m['sequence']}
        elif n.cmd == 'appliquer':
            sortie = appliquer(n.lot, n.cle, n.racine, n.etat, liste(n.domaines), n.sante)
        elif n.cmd == 'retour-arriere':
            sortie = retour_arriere(n.racine, n.etat, liste(n.domaines))
        else:
            sortie = attester_banc(n.lot, n.cle, n.cle_privee, n.rapport)
    except ErreurLot as err:
        print(json.dumps({'refus': err.code, 'message': err.message}, ensure_ascii=False), file=sys.stderr)
        return 2
    print(json.dumps(sortie, sort_keys=True, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
