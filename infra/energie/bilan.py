#!/usr/bin/env python3
"""E-08 / INF-16 / §5.5 : dimensionnement énergétique d'un site à partir de puissances MESURÉES.

Entrée : CSV « equipement,quantite,watts » (relevés de wattmètre, 7 jours, charge PRF-01), par site.
Formules (erratum E-08) :
  P            = Σ quantité × watts + climatisation (rapport froid/chaleur × charge informatique)
  batteries    = P × t / (DoD × η × SoH_fin)
  champ (kWc)  = (P × 24 + P × t / J_recharge) / (H_min × PR)
Usage : bilan.py relevés.csv [--autonomie 24] [--dod 0.8] [--rendement 0.9] [--soh 0.8]
                  [--recharge-jours 3] [--ensoleillement 4.5] [--pr 0.75] [--clim 0.35]
"""
import argparse
import csv
import json
import sys


def bilan(equipements, autonomie_h=24.0, dod=0.8, rendement=0.9, soh=0.8, recharge_j=3.0,
          ensoleillement_h=4.5, pr=0.75, clim=0.35):
    if not equipements:
        raise ValueError('aucun équipement mesuré')
    for e in equipements:
        if e['quantite'] < 0 or e['watts'] < 0:
            raise ValueError(f"valeur négative : {e['equipement']}")
    for nom, v, bas, haut in (('dod', dod, 0.1, 1), ('rendement', rendement, 0.5, 1), ('soh', soh, 0.5, 1),
                              ('pr', pr, 0.3, 1), ('ensoleillement', ensoleillement_h, 0.5, 12)):
        if not bas <= v <= haut:
            raise ValueError(f'{nom} hors bornes [{bas}, {haut}] : {v}')
    informatique_kw = sum(e['quantite'] * e['watts'] for e in equipements) / 1000
    puissance_kw = informatique_kw * (1 + clim)
    energie_kwh = puissance_kw * autonomie_h
    batteries_kwh = energie_kwh / (dod * rendement * soh)
    champ_kwc = (puissance_kw * 24 + energie_kwh / recharge_j) / (ensoleillement_h * pr)
    return {'informatique_kw': round(informatique_kw, 3), 'puissance_kw': round(puissance_kw, 3),
            'energie_kwh': round(energie_kwh, 1), 'batteries_kwh': round(batteries_kwh, 1),
            'champ_kwc': round(champ_kwc, 1)}


def main():
    a = argparse.ArgumentParser()
    a.add_argument('releves')
    for nom, defaut in (('autonomie', 24), ('dod', 0.8), ('rendement', 0.9), ('soh', 0.8), ('recharge-jours', 3),
                        ('ensoleillement', 4.5), ('pr', 0.75), ('clim', 0.35)):
        a.add_argument(f'--{nom}', type=float, default=defaut)
    o = a.parse_args()
    with open(o.releves, newline='', encoding='utf-8') as f:
        eq = [{'equipement': r['equipement'], 'quantite': float(r['quantite']), 'watts': float(r['watts'])}
              for r in csv.DictReader(f)]
    print(json.dumps(bilan(eq, o.autonomie, o.dod, o.rendement, o.soh, o.recharge_jours, o.ensoleillement,
                           o.pr, o.clim), ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
