#!/usr/bin/env python3
"""SEC-04 : délais de correctifs mesurés et alerte sur dépassement.

Délais du TDR : faille critique exploitée 72 h ; critique 7 jours ; élevée 30 jours ; le reste à la fenêtre mensuelle.
Entrées : rapport JSON d'osv-scanner (`osv-scanner scan source --format json`), catalogue des failles exploitées de
la CISA (KEV, facultatif), registre des correctifs appliqués {identifiant: date} (facultatif).
Sorties : tableau JSON, métriques au format texte Prometheus. Code retour 1 si un délai est dépassé.
Hypothèse écrite, à confirmer par le MOA : la « fenêtre mensuelle » est le mois civil qui suit la publication
(échéance = dernier jour de ce mois, 23 h 59 min 59 s UTC). Aucune base de failles hors ligne n'est utilisée ici.
Usage : delais_correctifs.py --osv osv.json [--kev kev.json] [--appliques registre.json] [--maintenant ISO] [--metriques f.prom]
"""
import argparse
import calendar
import datetime as dt
import json
import sys

UTC = dt.timezone.utc
H72 = dt.timedelta(hours=72)
J7 = dt.timedelta(days=7)
J30 = dt.timedelta(days=30)
LIBELLES = {'CRITICAL': 9.0, 'HIGH': 7.0, 'MODERATE': 4.0, 'MEDIUM': 4.0, 'LOW': 0.1}


def date(texte):
    d = dt.datetime.fromisoformat(texte.replace('Z', '+00:00'))
    return d if d.tzinfo else d.replace(tzinfo=UTC)


def fin_du_mois_suivant(d):
    m = d.month % 12 + 1
    a = d.year + (1 if d.month == 12 else 0)
    jour = calendar.monthrange(a, m)[1]
    return dt.datetime(a, m, jour, 23, 59, 59, tzinfo=UTC)


def classer(score, exploitee):
    """Classe de délai : 72h, 7j, 30j ou mensuel."""
    if score >= 9.0:
        return '72h' if exploitee else '7j'
    if score >= 7.0:
        return '30j'
    return 'mensuel'


def echeance(classe, publiee):
    if classe == '72h':
        return publiee + H72
    if classe == '7j':
        return publiee + J7
    if classe == '30j':
        return publiee + J30
    return fin_du_mois_suivant(publiee)


def score_de(vuln, groupes):
    for g in groupes:
        if vuln['id'] in g.get('ids', []) and g.get('max_severity'):
            try:
                return float(g['max_severity'])
            except ValueError:
                pass
    lib = str(vuln.get('database_specific', {}).get('severity', '')).upper()
    if lib in LIBELLES:
        return LIBELLES[lib]
    raise ValueError(f"{vuln['id']} : gravité inconnue (ni score ni libellé)")


def analyser(osv, kev, appliques, maintenant):
    exploitees = {v['cveID'] for v in (kev or {}).get('vulnerabilities', [])}
    lignes = []
    for res in osv.get('results', []):
        for p in res.get('packages', []):
            for v in p.get('vulnerabilities', []):
                publiee = date(v['published'])
                score = score_de(v, p.get('groups', []))
                alias = {v['id'], *v.get('aliases', [])}
                exploitee = bool(alias & exploitees)
                classe = classer(score, exploitee)
                fin = echeance(classe, publiee)
                corrigee = date(appliques[v['id']]) if v['id'] in appliques else None
                reference = corrigee or maintenant
                lignes.append({
                    'id': v['id'], 'paquet': p['package']['name'], 'version': p['package']['version'],
                    'score': score, 'exploitee': exploitee, 'classe': classe,
                    'publiee': publiee.isoformat(), 'echeance': fin.isoformat(),
                    'corrigee': corrigee.isoformat() if corrigee else None,
                    'age_secondes': int((reference - publiee).total_seconds()),
                    'depassement': reference > fin,
                })
    return sorted(lignes, key=lambda l: l['id'])


def metriques(lignes):
    sortie = ['# TYPE souverain_correctif_age_secondes gauge', '# TYPE souverain_correctif_depassement gauge']
    for l in lignes:
        e = f'{{id="{l["id"]}",paquet="{l["paquet"]}",classe="{l["classe"]}",corrigee="{str(l["corrigee"] is not None).lower()}"}}'
        sortie.append(f'souverain_correctif_age_secondes{e} {l["age_secondes"]}')
        sortie.append(f'souverain_correctif_depassement{e} {1 if l["depassement"] else 0}')
    return '\n'.join(sortie) + '\n'


def main():
    a = argparse.ArgumentParser()
    a.add_argument('--osv', required=True)
    a.add_argument('--kev')
    a.add_argument('--appliques')
    a.add_argument('--maintenant')
    a.add_argument('--metriques')
    o = a.parse_args()
    osv = json.load(open(o.osv, encoding='utf-8'))
    kev = json.load(open(o.kev, encoding='utf-8')) if o.kev else None
    appliques = json.load(open(o.appliques, encoding='utf-8')) if o.appliques else {}
    maintenant = date(o.maintenant) if o.maintenant else dt.datetime.now(UTC)
    lignes = analyser(osv, kev, appliques, maintenant)
    if o.metriques:
        open(o.metriques, 'w', encoding='utf-8').write(metriques(lignes))
    print(json.dumps(lignes, ensure_ascii=False, indent=1))
    retard = [l['id'] for l in lignes if l['depassement']]
    for i in retard:
        print(f'DÉPASSEMENT {i}', file=sys.stderr)
    return 1 if retard else 0


if __name__ == '__main__':
    sys.exit(main())
