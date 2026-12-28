/**
 * T3-06 — supervision d'autonomie : OBS-09 (mesures d'environnement et d'énergie), OBS-10 (liaisons d'opérateur, de l'intérieur et de
 * l'observateur extérieur), OBS-11 (indicateurs d'autonomie du §3.2 dans le rapport mensuel), OBS-12 (actions automatiques et changements
 * dans le journal d'audit ET le tableau de bord). TST-23 pour OBS-09. Banc : infra/supervision/banc/autonomie.sh (conteneurs réels :
 * Prometheus, Alloy/blackbox, Grafana, PostgreSQL 18, iperf3, tc).
 *
 * CE QUI EST PROUVÉ : le chemin sonde → collecte → règle → rapport → tableau, sur des conteneurs réels ; latence, perte et débit des
 * liaisons recoupés avec des instruments indépendants (minuteur d'un autre processus, compteurs de l'émulateur côté serveur, compteurs du
 * noyau de `tc`, rapport réglé de `tc`). CE QUI NE L'EST PAS (« non vérifié ») : tout capteur, onduleur, batterie, groupe, wattmètre réels
 * (les valeurs de mesure d'environnement et d'énergie sont ÉCRITES par banc/mesure.sh : elles prouvent le chemin, jamais une mesure) ;
 * les liaisons réelles d'opérateur (émulateur HTTP et réseaux Docker) ; la bascule automatique vers la liaison de secours ; l'historique de
 * 30 jours des indicateurs est ÉCRIT (blocs rétro-remplis par promtool) : il prouve le calcul, pas le fonctionnement sur 30 jours.
 * AUT_PREFIXE : préfixe des conteneurs ; SUP_CONF : configuration à éprouver (essais d'injection de défaut).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { capaciteMontanteRegion } from '../../contracts/src/montant.js';
import { journaliserActionAutomatique } from '../../apps/api/src/domaine/actions-automatiques.js';
import { demanderChangement, empreinteChangement } from '../../apps/api/src/domaine/changements.js';
import { auditer, sceller } from '../../apps/api/src/donnees/audit.js';
import { creerPool, transaction } from '../../apps/api/src/donnees/base.js';
import { migrer } from '../../apps/api/src/donnees/migrations.js';
import { mesuresAudit } from '../../apps/api/src/outils/exporter-autonomie.js';

const R = new URL('../../', import.meta.url).pathname;
const CONF = process.env['SUP_CONF'] ?? join(R, 'infra/supervision');
const P = process.env['AUT_PREFIXE'] ?? 'aut';
const PROM_IMG =
  'mirror.gcr.io/prom/prometheus:v3.16.0@sha256:e04987641b57704f408e31f6373ba4138ecf27cb4a165d24aabb6c38fddd0f06';
const PYTHON =
  'mirror.gcr.io/library/python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7';
const PROM = 'http://sup-prometheus:9090';
const OBS = 'http://sup-obs-prometheus:9090';
const GRAFANA = 'http://sup-grafana:3000';

const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 << 20 }).trim();
const dans = (c: string, ...a: string[]): string => docker('exec', `${P}-${c}`, ...a);
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function attendre<T>(quoi: string, essai: () => T | undefined | false, ms: number, pas = 3000): Promise<T> {
  const fin = Date.now() + ms;
  for (;;) {
    let v: T | undefined | false;
    try {
      v = essai();
    } catch {
      v = undefined;
    }
    if (v !== undefined && v !== false) return v;
    if (Date.now() > fin) throw new Error(`délai dépassé : ${quoi}`);
    await pause(pas);
  }
}
const get = (url: string): string => dans('client', 'wget', '-q', '-O-', url);
const post = (url: string, corps: string): string =>
  dans('client', 'wget', '-q', '-O-', '--header', 'Content-Type: application/json', `--post-data=${corps}`, url);

interface Serie {
  metric: Record<string, string>;
  value: [number, string];
}
/** Requête instantanée ; renvoie les séries (vide si aucune). */
function q(base: string, expr: string): Serie[] {
  const r = JSON.parse(get(`${base}/api/v1/query?query=${encodeURIComponent(expr)}`)) as {
    status: string;
    data: { result: Serie[] };
  };
  if (r.status !== 'success') throw new Error(`requête refusée : ${expr}`);
  return r.data.result;
}
const valeur = (base: string, expr: string): number | undefined => {
  const s = q(base, expr)[0];
  return s === undefined ? undefined : Number(s.value[1]);
};
const source = (serie: string, v: number): void => {
  dans('sources', 'sh', '/mesure.sh', serie, String(v));
};
const lien = (l: 'a' | 'b', reglage: Record<string, unknown>): void => {
  dans(`lien-${l}`, 'sh', '-c', `echo '${JSON.stringify(reglage)}' > /conf/lien.json`);
};
const ip = (conteneur: string, reseau: string): string =>
  docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${P}-${reseau}").IPAddress}}`, `${P}-${conteneur}`);
const compteurs = (l: 'a' | 'b'): Record<string, { vues: number; coupees: number }> => {
  // Lu depuis le conteneur de l'émulateur lui-même (le serveur compte ce qu'il reçoit : instrument indépendant des sondes).
  const c = JSON.parse(
    dans(
      `lien-${l}`,
      'python3',
      '-I',
      '-c',
      'import urllib.request;print(urllib.request.urlopen("http://127.0.0.1/compteurs").read().decode())',
    ),
  ) as { vues: Record<string, number>; coupees: Record<string, number> };
  return Object.fromEntries(Object.keys(c.vues).map((k) => [k, { vues: c.vues[k] ?? 0, coupees: c.coupees[k] ?? 0 }]));
};
const py = (script: string, ...args: string[]): { code: number; sortie: string; erreur: string } => {
  const r = spawnSync('python3', ['-I', join(CONF, script), ...args], { encoding: 'utf8' });
  return { code: r.status ?? -1, sortie: r.stdout, erreur: r.stderr };
};

/** Historique d'essai ÉCRIT (30 jours), rétro-rempli dans Prometheus par promtool avant le démarrage du banc. */
const FIN = Math.floor((Date.now() / 1000 - 3 * 3600) / 3600) * 3600; // alignée sur l'heure, 3 h dans le passé
const J = 86400;
const PAS = 300;
function historique(): string {
  const lignes: string[] = [];
  const serie = (nom: string, etiq: string, debut: number, fin: number, f: (t: number) => number): void => {
    lignes.push(`# TYPE ${nom} gauge`);
    for (let t = debut; t < fin; t += PAS) lignes.push(`${nom}{${etiq}} ${String(f(t))} ${String(t)}`);
  };
  const deb = FIN - 30 * J;
  const entre = (t: number, a: number, b: number): boolean => t >= FIN - a * J && t < FIN - b * J;
  // Réseau : liaisons coupées 12 j [-28 ; -16) dont réseau local en panne 1 j [-22 ; -21) (coupe la série : 6 j puis 5 j),
  // puis liaisons coupées 8 j [-10 ; -2), réseau local en service : la plus longue période valable est de 8 jours.
  for (const l of ['lien-a', 'lien-b'])
    serie(
      'probe_success',
      `job="liaisons-interieur",instance="http://${l}/",liaison="${l}",point_de_vue="interieur"`,
      deb,
      FIN,
      (t) => (entre(t, 28, 16) || entre(t, 10, 2) ? 0 : 1),
    );
  serie('reseau_local_disponible', 'ressource="dns-dhcp"', deb, FIN, (t) => (entre(t, 22, 21) ? 0 : 1));
  // Humain : actions humaines aux jours -29,5 ; -26,5 ; -20,5 ; -17,5 ; -3 ; -1 (avant FIN) : le plus long intervalle est de 14,5 j = 348 h.
  const actions = [29.5, 26.5, 20.5, 17.5, 3, 1].map((d) => FIN - d * J);
  serie('intervention_humaine_derniere_timestamp_secondes', '', actions[0] ?? deb, FIN, (t) =>
    Math.max(...actions.filter((a) => a <= t)),
  );
  // Énergie : consommation 2 000 W, sauf 2 h à 3 000 W au jour -10 ; énergie utile à pleine charge 64 800 Wh.
  serie('autonomie:consommation_watts', '', deb, FIN, (t) =>
    t >= FIN - 10 * J && t < FIN - 10 * J + 7200 ? 3000 : 2000,
  );
  serie('autonomie:energie_pleine_charge_wh', '', deb, FIN, () => 64800);
  // Reprise : 20 applications, 19 en 20 min et une en 40 min ; reconstruction 18 h ; relève : 1 administrateur formé.
  for (let i = 1; i <= 20; i++)
    serie('reprise_application_duree_secondes', `application="app-${String(i)}"`, FIN - 3 * J, FIN - 3 * J + PAS, () =>
      i === 20 ? 2400 : 1200,
    );
  serie('reconstruction_duree_secondes', '', FIN - 4 * J, FIN - 4 * J + PAS, () => 64800);
  serie('releve_administrateurs_formes', '', FIN - 1 * J, FIN - 1 * J + PAS, () => 1);
  return `${lignes.join('\n')}\n# EOF\n`;
}

let pool: pg.Pool;
let baseAudit: { url: string; pool: pg.Pool };
const debutBanc = { t: 0 };

beforeAll(async () => {
  const dossier = mkdtempSync(join(tmpdir(), `${P}-histo-`));
  writeFileSync(join(dossier, 'histo.om'), historique());
  const volume = `${P}-prom-prep`;
  docker('volume', 'rm', '-f', volume);
  docker('volume', 'create', volume);
  docker(
    'run',
    '--rm',
    '--user',
    'root',
    '-v',
    `${volume}:/sortie`,
    '-v',
    `${dossier}:/entree:ro`,
    '--entrypoint',
    'promtool',
    PROM_IMG,
    'tsdb',
    'create-blocks-from',
    'openmetrics',
    '/entree/histo.om',
    '/sortie',
  );
  execFileSync(join(R, 'infra/supervision/banc/autonomie.sh'), ['creer'], {
    encoding: 'utf8',
    stdio: 'pipe',
    env: { ...process.env, SUP_CONF: CONF, AUT_PREFIXE: P, AUT_DONNEES_PROM: volume },
    timeout: 500_000,
  });
  debutBanc.t = Date.now();
  docker('volume', 'rm', '-f', volume);
  const port = /:(\d+)$/.exec(docker('port', `${P}-journal-audit`, '5432').split('\n')[0] ?? '')?.[1];
  const url = `postgres://postgres:essai-banc@127.0.0.1:${String(port)}/souverain`;
  baseAudit = { url, pool: creerPool(url) };
  pool = baseAudit.pool;
}, 560_000);

afterAll(async () => {
  await pool.end().catch(() => undefined);
  if (process.env['SUP_GARDER'] === undefined)
    execFileSync(join(R, 'infra/supervision/banc/autonomie.sh'), ['detruire'], {
      env: { ...process.env, AUT_PREFIXE: P },
    });
}, 120_000);

describe('OBS-09 — modèle et collecte des mesures d’environnement et d’énergie (TST-23)', () => {
  it('OBS-09 : la source d’essai respecte le modèle complet ; une exposition fautive est refusée (nom inconnu, hors plage, sans ressource, mesure absente)', () => {
    const expo = get('http://sup-sources-mesures/metrics');
    const dossier = mkdtempSync(join(tmpdir(), `${P}-expo-`));
    const ecrire = (n: string, t: string): string => {
      const f = join(dossier, n);
      writeFileSync(f, t);
      return f;
    };
    const bon = py('autonomie/verifier_mesures.py', '--complet', ecrire('bon.prom', expo));
    expect(bon.sortie).toBe('');
    expect(bon.code).toBe(0);
    const faute = (t: string, ...motifs: RegExp[]): void => {
      const r = py('autonomie/verifier_mesures.py', ecrire('mauvais.prom', t));
      expect(r.code, t).toBe(1);
      for (const m of motifs) expect(r.sortie).toMatch(m);
    };
    faute(`${expo}\nlocal_temperatur_celsius{ressource="local-1"} 20\n`, /inconnue du modèle/);
    faute(`${expo}\nlocal_temperature_celsius{ressource="local-1"} 999\n`, /hors de la plage/);
    faute(`${expo}\nlocal_humidite_pourcent 40\n`, /étiquette « ressource » absente/);
    faute(`${expo}\nbatterie_charge_pourcent{ressource="b"} NaN\n`, /valeur non finie/);
    faute(`${expo}\nclimatisation_unite_en_marche{ressource="l"} 1\n`, /étiquette « unite » absente/);
    const incomplet = py(
      'autonomie/verifier_mesures.py',
      '--complet',
      ecrire('inc.prom', expo.replace(/^onduleur_alarme.*\n/m, '')),
    );
    expect(incomplet.code).toBe(1);
    expect(incomplet.sortie).toMatch(/onduleur_alarme : mesure du modèle absente/);
  });

  it('OBS-09 : chaque mesure est collectée chaque minute et conservée 1 an ; la valeur écrite atteint Prometheus ; la puissance produite et consommée, les batteries, l’onduleur et le groupe sont présents', async () => {
    const cible = (
      JSON.parse(get(`${PROM}/api/v1/targets`)) as {
        data: { activeTargets: { labels: { job: string }; scrapeInterval: string; health: string }[] };
      }
    ).data.activeTargets.find((t) => t.labels.job === 'environnement-energie');
    expect(cible?.scrapeInterval).toBe('1m');
    const drap = JSON.parse(get(`${PROM}/api/v1/status/flags`)) as { data: Record<string, string> };
    expect(drap.data['storage.tsdb.retention.time']).toBe('1y');
    source('local_temperature_celsius{ressource="local-1"}', 27.5);
    await attendre(
      'valeur écrite collectée',
      () => valeur(PROM, 'local_temperature_celsius{ressource="local-1"}') === 27.5,
      130_000,
    );
    const modele = JSON.parse(readFileSync(join(CONF, 'autonomie/modele-mesures.json'), 'utf8')) as {
      mesures: { nom: string; famille: string }[];
    };
    for (const famille of ['environnement', 'energie', 'batterie', 'onduleur', 'groupe'])
      for (const m of modele.mesures.filter((x) => x.famille === famille))
        expect(q(PROM, m.nom).length, m.nom).toBeGreaterThan(0);
  }, 200_000);

  it('OBS-09 : les échantillons sont espacés d’une minute (cadence mesurée sur au moins trois collectes)', async () => {
    await attendre(
      '3 échantillons',
      () => q(PROM, 'count_over_time(local_porte_ouverte[5m])').every((s) => Number(s.value[1]) >= 3),
      240_000,
      5000,
    );
    const r = JSON.parse(get(`${PROM}/api/v1/query?query=${encodeURIComponent('local_porte_ouverte[5m]')}`)) as {
      data: { result: { values: [number, string][] }[] };
    };
    const t = (r.data.result[0]?.values ?? []).map((v) => v[0]);
    expect(t.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < t.length; i++)
      expect((t[i] ?? 0) - (t[i - 1] ?? 0), `écart ${String(i)}`).toBeGreaterThanOrEqual(59);
    for (let i = 1; i < t.length; i++) expect((t[i] ?? 0) - (t[i - 1] ?? 0)).toBeLessThanOrEqual(61.5);
  }, 260_000);

  it('OBS-09 / OBS-11 : l’énergie utile et l’autonomie sont calculées par les règles (modèle E-08 : SoH, rendement 0,9, profondeur 0,8) sur les valeurs écrites', async () => {
    // 100 000 Wh nominaux, santé 90 %, rendement 0,9, DoD 0,8 : 100000 × 0,9 × 0,9 × 0,8 = 64 800 Wh à pleine charge.
    await attendre(
      'énergie à pleine charge',
      () => valeur(PROM, 'autonomie:energie_pleine_charge_wh') === 64800,
      60_000,
    );
    source('batterie_charge_pourcent{ressource="batteries-1"}', 50);
    // Charge 50 % : 100000 × 0,9 × (0,5 − 0,2) × 0,9 = 24 300 Wh ; consommation 2 000 W : 12,15 h.
    await attendre(
      'autonomie à 50 %',
      () => Math.abs((valeur(PROM, 'autonomie:energie_heures') ?? 0) - 12.15) < 0.001,
      150_000,
    );
    expect(valeur(PROM, 'autonomie:energie_utilisable_wh')).toBeCloseTo(24300, 3);
    source('batterie_charge_pourcent{ressource="batteries-1"}', 100);
  }, 260_000);

  it('OBS-09 : recoupement avec l’instrument indépendant — l’écart est calculé, et l’alerte est tenue 5 min avant de partir (promtool, règles chargées)', async () => {
    // Température : capteur 24 °C, sonde de référence 24,5 °C → 0,5 °C ; puis le capteur dérive à 30 °C → 5,5 °C.
    source('local_temperature_celsius{ressource="local-1"}', 30);
    await attendre(
      'écart de température',
      () => Math.abs((valeur(PROM, 'recoupement:ecart:local_temperature') ?? 0) - 5.5) < 0.001,
      150_000,
    );
    source('local_temperature_celsius{ressource="local-1"}', 24);
    // Consommation : onduleur 2 000 W, wattmètre 2 020 W → 0,0099 (1 %), sous la tolérance de 10 %.
    await attendre(
      'écart de consommation',
      () => Math.abs((valeur(PROM, 'recoupement:ecart:energie_consommee') ?? 1) - 20 / 2020) < 1e-6,
      100_000,
    );
    const modele = JSON.parse(readFileSync(join(CONF, 'autonomie/modele-mesures.json'), 'utf8')) as {
      recoupements: { grandeur: string; tolerance: number }[];
    };
    const regles = (
      parse(readFileSync(join(CONF, 'prometheus/regles-autonomie/autonomie.yml'), 'utf8')) as {
        groups: { rules: { alert?: string; expr: string; for?: string }[] }[];
      }
    ).groups.flatMap((g) => g.rules);
    for (const r of modele.recoupements) {
      const a = regles.find((x) => x.alert !== undefined && x.expr.startsWith(`recoupement:ecart:${r.grandeur} >`));
      expect(a?.expr, r.grandeur).toBe(`recoupement:ecart:${r.grandeur} > ${String(r.tolerance)}`);
      expect(a?.for).toBe('5m');
    }
    // Alerte rejouée par promtool : série d'écart à 5,5 °C pendant 10 min, l'alerte n'est pas là à 4 min, elle y est à 6 min.
    const dossier = mkdtempSync(join(tmpdir(), `${P}-regles-`));
    writeFileSync(
      join(dossier, 'test.yml'),
      [
        'rule_files: [/regles/autonomie.yml]',
        'evaluation_interval: 1m',
        'tests:',
        '  - interval: 1m',
        '    input_series:',
        '      - series: \'local_temperature_celsius{ressource="local-1"}\'',
        '        values: "30x15"',
        '      - series: \'local_temperature_reference_celsius{ressource="local-1"}\'',
        '        values: "24.5x15"',
        '    alert_rule_test:',
        '      - { eval_time: 4m, alertname: RecoupementTemperatureDivergent, exp_alerts: [] }',
        '      - eval_time: 6m',
        '        alertname: RecoupementTemperatureDivergent',
        '        exp_alerts:',
        '          - exp_labels: { ressource: local-1, severity: moyenne }',
        '            exp_annotations:',
        '              resume: "La température de local-1 diverge de la sonde de référence de 5.5 °C."',
        '              ressource: local-1',
        '              cause_probable: "Capteur dérivé ou mal placé, sonde de référence défaillante."',
        '              procedure: docs/exploitation/guides/mesures-divergentes.md',
      ].join('\n'),
    );
    const sortie = docker(
      'run',
      '--rm',
      '--user',
      'root',
      '-v',
      `${dossier}:/t:ro`,
      '-v',
      `${join(CONF, 'prometheus/regles-autonomie')}:/regles:ro`,
      '--entrypoint',
      'promtool',
      PROM_IMG,
      'test',
      'rules',
      '/t/test.yml',
    );
    expect(sortie).toMatch(/SUCCESS/);
  }, 420_000);

  it('OBS-09 : les tableaux « environnement et énergie » et « liaisons » sont provisionnés ; chaque expression se calcule sans erreur et les mesures du banc y apparaissent', () => {
    for (const uid of ['souverain-environnement-energie', 'souverain-liaisons']) {
      const d = JSON.parse(get(`${GRAFANA}/api/dashboards/uid/${uid}`)) as {
        dashboard: { panels: { title: string; targets: { expr: string }[] }[] };
      };
      expect(d.dashboard.panels.length).toBeGreaterThanOrEqual(4);
      for (const p of d.dashboard.panels)
        for (const t of p.targets) {
          const n = q(PROM, t.expr).length;
          if (uid === 'souverain-environnement-energie' && !/recoupement|autonomie/.test(t.expr))
            expect(n, `${p.title} : ${t.expr}`).toBeGreaterThan(0);
        }
    }
  });
});

describe('OBS-10 — liaisons d’opérateur mesurées de l’intérieur et de l’observateur extérieur, recoupées avec des instruments indépendants', () => {
  it('OBS-10 : l’intérieur et l’observateur mesurent chacun les deux liaisons, par leur propre Prometheus (réseaux distincts)', async () => {
    await attendre(
      'sondes des deux points de vue',
      () =>
        [PROM, OBS].every(
          (b) =>
            q(b, 'probe_success{job=~"liaisons-.*"}').length === 2 &&
            q(b, 'probe_success{job=~"liaisons-.*"}').every((s) => s.value[1] === '1'),
        ),
      90_000,
    );
    const reseauxInt = JSON.parse(
      docker('inspect', '-f', '{{json .NetworkSettings.Networks}}', `${P}-sonde-liaisons`),
    ) as Record<string, unknown>;
    const reseauxObs = JSON.parse(
      docker('inspect', '-f', '{{json .NetworkSettings.Networks}}', `${P}-obs-sonde-liaisons`),
    ) as Record<string, unknown>;
    expect(
      Object.keys(reseauxInt)
        .filter((n) => n.includes('lien'))
        .sort(),
    ).toEqual([`${P}-lien-a-int`, `${P}-lien-b-int`]);
    expect(
      Object.keys(reseauxObs)
        .filter((n) => n.includes('lien'))
        .sort(),
    ).toEqual([`${P}-lien-a-ext`, `${P}-lien-b-ext`]);
    expect(q(PROM, 'probe_success{point_de_vue="observateur"}')).toHaveLength(0);
    expect(q(OBS, 'probe_success{point_de_vue="interieur"}')).toHaveLength(0);
  }, 120_000);

  it('OBS-10 : la latence d’une liaison retardée de 300 ms est mesurée par les deux points de vue et recoupée avec un minuteur indépendant', async () => {
    lien('a', { delai_ms: 300 });
    await attendre(
      'latence vue des deux côtés',
      () =>
        [PROM, OBS].every(
          (b) =>
            (valeur(b, 'probe_duration_seconds{liaison="lien-a"}') ?? 0) >= 0.3 &&
            (valeur(b, 'probe_duration_seconds{liaison="lien-b"}') ?? 1) < 0.2,
        ),
      90_000,
    );
    // Instrument indépendant : un autre processus (Python, perf_counter) sur le même réseau, hors de la chaîne Alloy/Prometheus.
    const script =
      'import time,urllib.request\nt=[]\nfor _ in range(6):\n s=time.perf_counter();urllib.request.urlopen("http://lien-a/").read();t.append(time.perf_counter()-s)\nprint(sum(t)/len(t))';
    const independant = Number(
      docker('run', '--rm', '--network', `${P}-lien-a-int`, PYTHON, 'python3', '-I', '-c', script),
    );
    expect(independant).toBeGreaterThanOrEqual(0.3);
    for (const b of [PROM, OBS]) {
      const mesure = valeur(b, 'probe_duration_seconds{liaison="lien-a"}') ?? 0;
      expect(Math.abs(mesure - independant), b).toBeLessThan(0.15);
    }
    // La règle d'enregistrement donne la moyenne glissante sur 5 min (ici mêlée aux sondes d'avant le réglage) : elle augmente.
    await attendre(
      'latence glissante calculée',
      () => (valeur(PROM, 'liaison:latence_secondes:5m{liaison="lien-a"}') ?? 0) > 0.1,
      120_000,
    );
    lien('a', {});
  }, 330_000);

  it('OBS-10 : la perte est celle que l’émulateur impose (compteurs côté serveur) ; une liaison coupée déclenche LiaisonCoupee vue des deux côtés, puis se résout', async () => {
    // lien-b : une requête sur deux coupée, PAR source (chaque point de vue a sa propre cadence) ; lien-a : coupée.
    const avant = compteurs('b');
    const t0 = Date.now() / 1000;
    lien('b', { un_sur: 2 });
    lien('a', { coupe: true });
    for (const b of [PROM, OBS]) {
      await attendre(
        `LiaisonCoupee (${b})`,
        () => q(b, 'ALERTS{alertname="LiaisonCoupee",alertstate="firing",liaison="lien-a"}').length === 1,
        200_000,
        5000,
      );
      expect(
        q(b, 'ALERTS{alertname="LiaisonCoupee",alertstate="firing",liaison="lien-b"}'),
        'la liaison dégradée mais joignable n’alerte pas',
      ).toHaveLength(0);
    }
    while (Date.now() / 1000 - t0 < 190) await pause(5000);
    const t1 = Date.now() / 1000;
    const apres = compteurs('b');
    const fenetre = `${String(Math.ceil(t1 - t0))}s`;
    for (const [vue, base, reseau] of [
      ['interieur', PROM, 'lien-b-int'],
      ['observateur', OBS, 'lien-b-ext'],
    ] as const) {
      const conteneur = vue === 'interieur' ? 'sonde-liaisons' : 'obs-sonde-liaisons';
      const adresse = ip(conteneur, reseau);
      const dv = (apres[adresse]?.vues ?? 0) - (avant[adresse]?.vues ?? 0);
      const dc = (apres[adresse]?.coupees ?? 0) - (avant[adresse]?.coupees ?? 0);
      const echecs =
        valeur(base, `sum_over_time((1 - probe_success{liaison="lien-b",point_de_vue="${vue}"})[${fenetre}:15s])`) ??
        -1;
      const total =
        valeur(base, `count_over_time(probe_success{liaison="lien-b",point_de_vue="${vue}"}[${fenetre}])`) ?? -1;
      // Instrument indépendant : le serveur compte ce qu'il a reçu et ce qu'il a coupé ; la sonde compte ce qu'elle a vu échouer.
      expect(dv, vue).toBeGreaterThanOrEqual(10);
      expect(Math.abs(total - dv), `${vue} : sondes vues par Prometheus / reçues par le serveur`).toBeLessThanOrEqual(
        2,
      );
      expect(Math.abs(echecs - dc), `${vue} : échecs vus par Prometheus / coupures du serveur`).toBeLessThanOrEqual(2);
      expect(dc / dv, vue).toBeGreaterThan(0.35);
      expect(dc / dv, vue).toBeLessThan(0.65);
    }
    lien('a', {});
    lien('b', {});
    for (const b of [PROM, OBS])
      await attendre(
        `LiaisonCoupee résolue (${b})`,
        () => q(b, 'ALERTS{alertname="LiaisonCoupee",alertstate="firing"}').length === 0,
        150_000,
        5000,
      );
    const r = JSON.parse(get(`${PROM}/api/v1/rules?type=alert`)) as {
      data: {
        groups: { rules: { name: string; labels: Record<string, string>; annotations: Record<string, string> }[] }[];
      };
    };
    const a = r.data.groups.flatMap((g) => g.rules).find((x) => x.name === 'LiaisonCoupee');
    expect(a?.labels['severity']).toBe('haute');
    expect(a?.annotations['procedure']).toBe('docs/exploitation/guides/liaison.md');
  }, 520_000);

  it('OBS-10 : le débit mesuré par iperf3 (script de PRF-04) est publié, des deux points de vue, et recoupé avec le débit réglé et les compteurs du noyau', async () => {
    const script = join(R, 'infra/reseau/mesure-montante.sh');
    const sorties = mkdtempSync(join(tmpdir(), `${P}-debit-`));
    const reglages = {
      interieur: { 'lien-a': 20, 'lien-b': 50 },
      observateur: { 'lien-a': 10, 'lien-b': 40 },
    } as const;
    for (const vue of ['interieur', 'observateur'] as const) {
      const c = vue === 'interieur' ? 'debit-int' : 'debit-obs';
      docker('cp', script, `${P}-${c}:/mesure-montante.sh`);
      const sens = vue === 'interieur' ? 'montant' : 'descendant';
      const fichiers: string[] = [];
      for (const l of ['a', 'b'] as const) {
        const reseau = `lien-${l}-${vue === 'interieur' ? 'int' : 'ext'}`;
        const adresse = ip(c, reseau);
        const dev = dans(c, 'sh', '-c', `ip -o -4 addr show | awk '$4 ~ /^${adresse}\\//{print $2}'`);
        const debitReg = reglages[vue][`lien-${l}`];
        dans(
          c,
          'tc',
          'qdisc',
          'replace',
          'dev',
          dev,
          'root',
          'tbf',
          'rate',
          `${String(debitReg)}mbit`,
          'burst',
          '32kbit',
          'latency',
          '400ms',
        );
        const noyau = (): number =>
          Number(/Sent (\d+) bytes/.exec(dans(c, 'tc', '-s', 'qdisc', 'show', 'dev', dev))?.[1]);
        const avant = noyau();
        dans(c, 'bash', '/mesure-montante.sh', vue, `lien-${l}`, adresse, `iperf-${l}`, '2', '4');
        const octetsNoyau = noyau() - avant;
        const brut = [1, 2].map((n) => dans(c, 'cat', `mesures/${vue}/lien-${l}-${String(n)}.json`));
        const doc = brut.map(
          (b) =>
            JSON.parse(b) as {
              end: { sum_sent: { seconds: number; bytes: number }; sum_received: { bits_per_second: number } };
            },
        );
        const secondes = doc.reduce((s, d) => s + d.end.sum_sent.seconds, 0);
        const parNoyau = (octetsNoyau * 8) / 1e6 / secondes; // instrument indépendant d'iperf3 : compteur du noyau
        const parIperf = Math.min(...doc.map((d) => d.end.sum_received.bits_per_second / 1e6));
        expect(parIperf, `${vue}/${l} iperf3 vs débit réglé`).toBeGreaterThan(debitReg * 0.85);
        expect(parIperf).toBeLessThan(debitReg * 1.05);
        expect(Math.abs(parNoyau - parIperf) / parNoyau, `${vue}/${l} iperf3 vs noyau`).toBeLessThan(0.1);
        const dossier = join(sorties, vue, vue);
        mkdirSync(dossier, { recursive: true });
        brut.forEach((b, i) => {
          writeFileSync(join(dossier, `lien-${l}-${String(i + 1)}.json`), b);
        });
        fichiers.push(`lien-${l}`);
      }
      const prom = join(sorties, vue, 'liaison_debit.prom');
      const r = py(
        'autonomie/debit_vers_metriques.py',
        '--dossier',
        join(sorties, vue, vue),
        '--point-de-vue',
        vue,
        '--sens',
        sens,
        '--sortie',
        prom,
      );
      expect(r.code, r.erreur).toBe(0);
      docker('cp', prom, `${P}-${c}:/metriques/liaison_debit.prom`);
      // Même lecture que le plan de contrôle (PRF-04) : plancher du minimum des séries.
      const cap = capaciteMontanteRegion(
        ['lien-a', 'lien-b'].map((l) => ({
          liaison: l,
          sorties: [1, 2].map((n) => readFileSync(join(sorties, vue, vue, `${l}-${String(n)}.json`), 'utf8')),
        })),
      );
      const texte = readFileSync(prom, 'utf8');
      for (const l of cap.liaisons) {
        const m = new RegExp(
          `liaison_debit_mbps\\{liaison="${l.liaison}",point_de_vue="${vue}",sens="${sens}"\\} ([0-9.]+)`,
        ).exec(texte);
        expect(Math.floor(Number(m?.[1])), `${vue}/${l.liaison}`).toBe(l.mbps);
      }
    }
    for (const [vue, base] of [
      ['interieur', PROM],
      ['observateur', OBS],
    ] as const)
      await attendre(
        `débit publié (${vue})`,
        () => q(base, `liaison_debit_mbps{point_de_vue="${vue}"}`).length === 2,
        150_000,
        5000,
      );
    // Une série en échec n'est jamais un débit nul : aucune ligne.
    const vide = mkdtempSync(join(tmpdir(), `${P}-vide-`));
    mkdirSync(join(vide, 'r'));
    writeFileSync(join(vide, 'r', 'lien-a-1.json'), JSON.stringify({ error: 'unable to connect', end: {} }));
    const r = py(
      'autonomie/debit_vers_metriques.py',
      '--dossier',
      join(vide, 'r'),
      '--point-de-vue',
      'interieur',
      '--sens',
      'montant',
      '--sortie',
      join(vide, 'x.prom'),
    );
    expect(r.code).toBe(3);
    expect(readFileSync(join(vide, 'x.prom'), 'utf8')).not.toMatch(/liaison_debit_mbps\{/);
  }, 600_000);
});

describe('OBS-11 — indicateurs d’autonomie du §3.2 publiés dans le rapport mensuel (OBS-05)', () => {
  const rapport = (...a: string[]): string =>
    docker(
      'run',
      '--rm',
      '--network',
      `${P}-interne`,
      '-v',
      `${CONF}:/s:ro`,
      PYTHON,
      'python3',
      '-I',
      '/s/rapport_mensuel.py',
      '--prometheus',
      PROM,
      '--fenetre',
      '30d',
      ...a,
    );

  it('OBS-11 : sur l’historique ÉCRIT de 30 jours, chaque indicateur sort de la valeur connue du générateur (calcul prouvé, pas mesure)', () => {
    const r = JSON.parse(rapport('--json-complet')) as {
      services: unknown[];
      autonomie: { axe: string; valeur?: number | string; statut: string; maximum_s?: number; cible_48h?: string }[];
      recoupements: { grandeur: string; statut: string; ecart_max?: number }[];
    };
    const ligne = (axe: string): (typeof r.autonomie)[number] => {
      const l = r.autonomie.find((x) => x.axe === axe);
      if (l === undefined) throw new Error(`axe absent : ${axe}`);
      return l;
    };
    // Réseau : liaisons coupées [-28;-16) avec réseau local en panne [-22;-21) → 6 j et 5 j ; [-10;-2) → 8 j : plus long = 8 j.
    expect(Number(ligne('Réseau').valeur)).toBeGreaterThan(7.99);
    expect(Number(ligne('Réseau').valeur)).toBeLessThan(8.02);
    expect(ligne('Réseau').statut).toBe('non démontré'); // 8 j < 30 j
    // Énergie : 64 800 Wh utiles / 3 000 W (heure la plus chargée) = 21,6 h < 24 h.
    expect(Number(ligne('Énergie').valeur)).toBeCloseTo(21.6, 1);
    expect(ligne('Énergie').statut).toBe('non atteint');
    expect(ligne('Énergie').cible_48h).toBe('non atteinte');
    // Humain : plus long intervalle entre deux actions humaines : 14,5 j = 348 h ≥ 72 h.
    expect(Number(ligne('Humain').valeur)).toBeGreaterThan(347.8);
    expect(Number(ligne('Humain').valeur)).toBeLessThan(348.4);
    expect(ligne('Humain').statut).toBe('atteint');
    // Reprise : 19 applications sur 20 en ≤ 30 min (95 %), la dernière en 40 min ≤ 60 min.
    expect(Number(ligne('Reprise').valeur)).toBe(95);
    expect(ligne('Reprise').maximum_s).toBe(2400);
    expect(ligne('Reprise').statut).toBe('atteint');
    expect(Number(ligne('Reconstruction').valeur)).toBe(18);
    expect(ligne('Reconstruction').statut).toBe('atteint');
    expect(ligne('Relève').valeur).toBe(1);
    expect(ligne('Relève').statut).toBe('non atteint');
    expect(ligne('Économie').statut).toBe('non mesuré'); // aucune source : ni atteint ni manqué
    expect(r.recoupements.map((x) => x.grandeur).sort()).toEqual([
      'batterie_charge',
      'energie_consommee',
      'local_temperature',
    ]);
    expect(r.recoupements.every((x) => x.statut === 'concordant')).toBe(true);
    expect(r.services).toHaveLength(4);
  }, 120_000);

  it('OBS-11 : le rapport mensuel imprimé publie le tableau des indicateurs et le recoupement ; --json reste la liste des classes de service (OBS-05)', () => {
    const md = rapport();
    expect(md).toMatch(/# Rapport de service/);
    expect(md).toMatch(/# Indicateurs d'autonomie \(TDR §3\.2\)/);
    for (const axe of ['Réseau', 'Énergie', 'Humain', 'Reprise', 'Reconstruction', 'Relève', 'Économie'])
      expect(md).toContain(`| ${axe} |`);
    expect(md).toMatch(/\| Économie \|.*\| non mesuré \|/);
    expect(md).toMatch(/Recoupement des mesures avec un instrument indépendant/);
    const classes = JSON.parse(rapport('--json')) as { classe: string }[];
    expect(Array.isArray(classes)).toBe(true);
    expect(classes.map((c) => c.classe)).toEqual(['statique', 'bronze', 'argent', 'or']);
  }, 120_000);
});

describe('OBS-12 — actions automatiques et changements : journal d’audit ET tableau de bord (PostgreSQL et Grafana réels)', () => {
  it('OBS-12 : une action automatique (AUT-12) et un changement (EXP-06) écrits par le code de production paraissent dans le tableau Grafana ; le rôle du tableau ne lit que la vue', async () => {
    await migrer(pool, join(R, 'apps/api/migrations'));
    await pool.query(
      "INSERT INTO grappes_region (grappe, region) SELECT current_setting('cluster_name'), 'mere' ON CONFLICT DO NOTHING",
    );
    await pool.query("ALTER ROLE souverain_app PASSWORD 'essai-app'");
    const appUrl = baseAudit.url.replace('postgres:essai-banc', 'souverain_app:essai-app');
    const app = creerPool(appUrl);
    try {
      await transaction(app, (c) =>
        journaliserActionAutomatique(c, {
          composant: 'remediation',
          verbe: 'redemarrer_pod',
          ressource: 'pod/site-argent-0',
          motif: 'SiteIndisponible depuis 3 contrôles',
          resultat: 'reussie',
          tentative: 1,
        }),
      );
      const id = await transaction(app, (c) =>
        demanderChangement(
          c,
          { auteur: 'oidc:demandeur-1', correlation: 'a'.repeat(16) },
          {
            titre: 'Mise à jour du paramètre de délai',
            description: 'Passe le délai de l’application d’exemple de 30 à 45 secondes.',
            cible: 'parametre',
            empreinte: empreinteChangement({ delai: 45 }),
          },
        ),
      );
      await transaction(app, (c) =>
        auditer(c, { auteur: 'oidc:alice', action: 'organisation.creee', ressource: 'organisation/x' }),
      );
      expect(await sceller(app)).toBeGreaterThan(0);
      // Rôle de lecture du tableau (script fourni, mot de passe d'essai seulement).
      const sql = readFileSync(join(CONF, 'journal-audit-lecteur.sql'), 'utf8').replace(
        ':mot_de_passe',
        "'essai-lecteur'",
      );
      await pool.query(sql);
      const lecteur = new pg.Pool({
        connectionString: baseAudit.url.replace('postgres:essai-banc', 'souverain_supervision:essai-lecteur'),
      });
      try {
        expect(
          (await lecteur.query<{ n: number }>('SELECT count(*)::int AS n FROM supervision_actions')).rows[0]?.n,
        ).toBe(2);
        await expect(lecteur.query('SELECT * FROM journal_audit')).rejects.toMatchObject({ code: '42501' });
      } finally {
        await lecteur.end();
      }
      const d = JSON.parse(get(`${GRAFANA}/api/dashboards/uid/souverain-actions-changements`)) as {
        dashboard: { panels: { title: string; targets: { rawSql: string }[] }[] };
      };
      const lignes = (titre: string): string[][] => {
        const p = d.dashboard.panels.find((x) => x.title.startsWith(titre));
        if (p === undefined) throw new Error(titre);
        const corps = JSON.stringify({
          from: 'now-24h',
          to: 'now',
          queries: [
            {
              refId: 'A',
              datasource: { uid: 'journal-audit', type: 'grafana-postgresql-datasource' },
              rawSql: p.targets[0]?.rawSql,
              format: 'table',
              rawQuery: true,
              editorMode: 'code',
            },
          ],
        });
        const r = JSON.parse(post(`${GRAFANA}/api/ds/query`, corps)) as {
          results: { A: { error?: string; frames: { data: { values: unknown[][] } }[] } };
        };
        expect(r.results.A.error, titre).toBeUndefined();
        return r.results.A.frames[0]?.data.values.map((v) => v.map(String)) ?? [];
      };
      const auto = lignes('Actions automatiques (AUT-12)').flat();
      expect(auto).toContain('systeme:remediation');
      expect(auto).toContain('automatique.redemarrer_pod');
      expect(auto).toContain('pod/site-argent-0');
      expect(auto).not.toContain('organisation.creee');
      const chg = lignes('Changements (EXP-06)').flat();
      expect(chg).toContain('changement.demande');
      expect(chg).toContain(`changement/${id}`);
      // Même contenu dans le journal d'audit lui-même (source unique).
      const j = (
        await pool.query<{ action: string }>(
          "SELECT action FROM journal_audit WHERE action IN ('automatique.redemarrer_pod', 'changement.demande')",
        )
      ).rows
        .map((x) => x.action)
        .sort();
      expect(j).toEqual(['automatique.redemarrer_pod', 'changement.demande']);
      // Chemin journal → fichier texte → Alloy → Prometheus : la dernière intervention humaine arrive dans l'indicateur « Humain ».
      const dossier = mkdtempSync(join(tmpdir(), `${P}-audit-`));
      writeFileSync(join(dossier, 'audit.prom'), await mesuresAudit(pool));
      docker('cp', join(dossier, 'audit.prom'), `${P}-debit-int:/metriques/audit.prom`);
      const attendu = (
        await pool.query<{ t: string }>(
          "SELECT extract(epoch FROM max(date))::bigint AS t FROM journal_audit WHERE auteur ~ '^oidc:'",
        )
      ).rows[0]?.t;
      await attendre(
        'intervention humaine collectée',
        () =>
          valeur(PROM, 'intervention_humaine_derniere_timestamp_secondes{job="fichiers-texte-autonomie"}') ===
          Number(attendu),
        150_000,
        5000,
      );
      expect(valeur(PROM, 'actions_automatiques_total')).toBe(1);
      expect(valeur(PROM, 'changements_journalises_total')).toBe(1);
    } finally {
      await app.end();
    }
  }, 420_000);

  it('OBS-12 : la source « Journal d’audit » est provisionnée sans mot de passe dans le dépôt', () => {
    const sources = JSON.parse(get(`${GRAFANA}/api/datasources`)) as { uid: string; type: string }[];
    expect(sources.map((s) => s.uid)).toContain('journal-audit');
    const f = readFileSync(join(CONF, 'grafana/provisioning-journal-audit/datasources/journal-audit.yml'), 'utf8');
    expect(f).toContain('$GRAFANA_AUDIT_PASSWORD');
    expect(f).not.toMatch(/password:\s*[^$\s{]/);
  });
});
