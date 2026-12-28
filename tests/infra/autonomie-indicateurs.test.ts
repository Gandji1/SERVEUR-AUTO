/**
 * T3-06 — OBS-11 : règles de décision des indicateurs d'autonomie (infra/supervision/autonomie.py) sur des réponses de Prometheus
 * SIMULÉES (doublure de la couche de requête uniquement). Ces essais prouvent les seuils et les statuts du §3.2, branche par branche ;
 * ils ne prouvent aucune mesure : le chemin réel (Prometheus, Alloy, règles) est éprouvé par tests/infra/autonomie.test.ts.
 * SUP_CONF : configuration à éprouver (essais d'injection de défaut).
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const CONF = process.env['SUP_CONF'] ?? join(R, 'infra/supervision');

type Valeurs = Record<string, number | null>;
interface Ligne {
  axe: string;
  statut: string;
  valeur?: number | string;
  cible_48h?: string;
}
/** `valeurs` : sous-chaîne de la requête → réponse ; `reseau` : durée (s) de la plus longue période sans liaison, ou null. */
function indicateurs(valeurs: Valeurs, reseau: number | null, maintenant = 1_800_000_000): Ligne[] {
  const code = `
import importlib.util, json, sys, time
spec = importlib.util.spec_from_file_location("autonomie", ${JSON.stringify(join(CONF, 'autonomie.py'))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
V = json.loads(sys.argv[1]); RES = json.loads(sys.argv[2])
def valeur(base, expr):
    for k, v in V.items():
        if k in expr: return v
    return None
m.valeur = valeur
m.plus_longue_serie = lambda *a: None if RES is None else (RES, 260, 1000)
time.time = lambda: ${String(maintenant)}
print(json.dumps(m.indicateurs("http://x", "30d")))`;
  const r = spawnSync('python3', ['-I', '-c', code, JSON.stringify(valeurs), JSON.stringify(reseau)], {
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as Ligne[];
}
const axe = (l: Ligne[], a: string): Ligne => {
  const x = l.find((y) => y.axe === a);
  if (x === undefined) throw new Error(a);
  return x;
};
const J = 86400;
const base: Valeurs = {
  'autonomie:energie_pleine_charge_wh[': 100_000,
  'avg_over_time(autonomie:consommation_watts[30d])': 2000,
  'max_over_time(avg_over_time': 2000,
  intervention_humaine: 80 * 3600,
  'count(last_over_time(reprise_application_duree_secondes[30d]) <=': 19,
  'count(last_over_time(reprise_application_duree_secondes[30d]))': 20,
  'max(last_over_time(reprise_application_duree_secondes': 3000,
  reconstruction_duree_secondes: 20 * 3600,
  releve_administrateurs_formes: 2,
  economie_modele_couts_publie: 1,
  economie_comparaison_factures_timestamp_secondes: 1_800_000_000 - 10 * J,
  economie_seuil_rentabilite_calcule: 1,
};

describe('OBS-11 — décisions des indicateurs du §3.2', () => {
  it('OBS-11 : tout est atteint quand chaque valeur franchit sa cible (Réseau 30 j, Énergie 24 h et 48 h, Humain 72 h, Reprise, Reconstruction, Relève, Économie)', () => {
    const l = indicateurs(base, 30 * J);
    expect(l.map((x) => [x.axe, x.statut])).toEqual([
      ['Réseau', 'atteint'],
      ['Énergie', 'atteint'],
      ['Humain', 'atteint'],
      ['Reprise', 'atteint'],
      ['Reconstruction', 'atteint'],
      ['Relève', 'atteint'],
      ['Économie', 'atteint'],
    ]);
    expect(axe(l, 'Énergie').valeur).toBe(50); // 100 000 Wh / 2 000 W
    expect(axe(l, 'Énergie').cible_48h).toBe('atteinte');
  });

  it('OBS-11 : juste sous chaque cible, l’axe n’est pas atteint (29,9 j, 23,9 h, 71,9 h, 94 %, reprise d’une heure et une seconde, 24,1 h, 1 administrateur)', () => {
    const l = indicateurs(
      {
        ...base,
        'max_over_time(avg_over_time': 100_000 / 23.9,
        intervention_humaine: 71.9 * 3600,
        'count(last_over_time(reprise_application_duree_secondes[30d]) <=': 18.8,
        reconstruction_duree_secondes: 24.1 * 3600,
        releve_administrateurs_formes: 1,
      },
      29.9 * J,
    );
    expect(l.map((x) => [x.axe, x.statut])).toEqual([
      ['Réseau', 'non démontré'],
      ['Énergie', 'non atteint'],
      ['Humain', 'non démontré'],
      ['Reprise', 'non atteint'],
      ['Reconstruction', 'non atteint'],
      ['Relève', 'non atteint'],
      ['Économie', 'atteint'],
    ]);
    const tardive = indicateurs({ ...base, 'max(last_over_time(reprise_application_duree_secondes': 3601 }, J);
    expect(axe(tardive, 'Reprise').statut).toBe('non atteint'); // 100 % en 30 min mais une application à 60 min 1 s
  });

  it('OBS-11 : exactement à la cible, l’axe est atteint (30 j, 24 h, 72 h, 95 % en 30 min, 60 min, 24 h, 2 administrateurs)', () => {
    const l = indicateurs(
      {
        ...base,
        'autonomie:energie_pleine_charge_wh[': 48_000,
        'max_over_time(avg_over_time': 2000,
        intervention_humaine: 72 * 3600,
        'count(last_over_time(reprise_application_duree_secondes[30d]) <=': 19,
        'max(last_over_time(reprise_application_duree_secondes': 3600,
        reconstruction_duree_secondes: 24 * 3600,
        releve_administrateurs_formes: 2,
      },
      30 * J,
    );
    expect(l.slice(0, 6).map((x) => [x.axe, x.statut])).toEqual([
      ['Réseau', 'atteint'],
      ['Énergie', 'atteint'],
      ['Humain', 'atteint'],
      ['Reprise', 'atteint'],
      ['Reconstruction', 'atteint'],
      ['Relève', 'atteint'],
    ]);
    expect(axe(l, 'Énergie').cible_48h).toBe('non atteinte');
  });

  it('OBS-11 : entre 24 h et 48 h l’énergie est atteinte sans atteindre la cible de 48 h', () => {
    const l = indicateurs({ ...base, 'max_over_time(avg_over_time': 100_000 / 30 }, J);
    expect(axe(l, 'Énergie').statut).toBe('atteint');
    expect(axe(l, 'Énergie').cible_48h).toBe('non atteinte');
  });

  it('OBS-11 : sans aucune série, chaque axe est « non mesuré » — jamais un zéro ni un « atteint » par défaut', () => {
    const l = indicateurs(Object.fromEntries(Object.keys(base).map((k) => [k, null])), null);
    expect(l.map((x) => x.statut)).toEqual(Array<string>(7).fill('non mesuré'));
    expect(l.every((x) => x.valeur === undefined)).toBe(true);
  });

  it('OBS-11 : l’économie exige modèle publié, comparaison aux factures de moins de 31 jours et seuil de rentabilité calculé', () => {
    const faux = (v: Valeurs): string => axe(indicateurs({ ...base, ...v }, J), 'Économie').statut;
    expect(faux({ economie_modele_couts_publie: 0 })).toBe('non atteint');
    expect(faux({ economie_seuil_rentabilite_calcule: 0 })).toBe('non atteint');
    expect(faux({ economie_comparaison_factures_timestamp_secondes: 1_800_000_000 - 32 * J })).toBe('non atteint');
    expect(faux({ economie_comparaison_factures_timestamp_secondes: 1_800_000_000 - 31 * J })).toBe('atteint');
  });
});
