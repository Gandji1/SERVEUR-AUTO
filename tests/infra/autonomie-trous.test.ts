/**
 * T3-06 — trous de test relevés par la vérification indépendante : valeurs des règles de liaison EN VALEUR (promtool), minimum des séries
 * de débit, statut DIVERGENT du rapport mensuel, alerte CollecteEnvironnementEnPanne. Ce fichier complète tests/infra/autonomie.test.ts
 * sans le rejouer : il n'a besoin que de promtool (image Prometheus figée du banc, conteneur réel, sans réseau) et de python3.
 *
 * CE QUI EST PROUVÉ : le calcul des règles sur des séries d'entrée ÉCRITES (valeur attendue littérale, calculée à la main), la lecture du
 * minimum par le script de débit sur des fichiers iperf3 ÉCRITS, la décision « DIVERGENT » du rapport sur la réponse d'un Prometheus
 * SIMULÉ par un serveur HTTP d'essai (la règle de recoupement elle-même est éprouvée dans autonomie.test.ts). NON VÉRIFIÉ : toute mesure
 * réelle de liaison, de capteur ou d'onduleur (matériel).
 * Mutations (jouées sur une copie, SUP_CONF) : perte inversée + latence ×10 ; `max` pour `min` ; recoupement « toujours concordant » ;
 * alerte sur `== 1`, sans `for`, ou sur un autre job.
 */
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const R = new URL('../../', import.meta.url).pathname;
const CONF = process.env['SUP_CONF'] ?? join(R, 'infra/supervision');
const PROM_IMG =
  'mirror.gcr.io/prom/prometheus:v3.16.0@sha256:e04987641b57704f408e31f6373ba4138ecf27cb4a165d24aabb6c38fddd0f06';
const execFileP = promisify(execFile);

const travail = mkdtempSync(join(tmpdir(), 'h19-autonomie-'));

/** Rejoue un fichier de test de règles dans promtool (conteneur réel, sans réseau) ; renvoie code et sortie. */
function promtool(nom: string, test: unknown): { code: number; sortie: string } {
  const f = join(travail, `${nom}.yml`);
  writeFileSync(f, JSON.stringify(test)); // JSON est du YAML valide
  try {
    const sortie = execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '--network=none',
        '--user',
        'root',
        '-v',
        `${travail}:/t:ro`,
        '-v',
        `${join(CONF, 'prometheus/regles-autonomie')}:/regles:ro`,
        '--entrypoint',
        'promtool',
        PROM_IMG,
        'test',
        'rules',
        `/t/${nom}.yml`,
      ],
      { encoding: 'utf8', stdio: 'pipe', timeout: 120_000 },
    );
    return { code: 0, sortie };
  } catch (e) {
    const x = e as { status?: number; stdout?: string; stderr?: string };
    return { code: x.status ?? -1, sortie: `${x.stdout ?? ''}${x.stderr ?? ''}` };
  }
}

describe('OBS-10 — règles de liaison vérifiées EN VALEUR (promtool test rules, série d’entrée → valeur attendue littérale)', () => {
  // Sondes toutes les 15 s, 41 échantillons (10 min). Fenêtre de 5 min à 10 min = 20 échantillons (t = 315 s … 600 s).
  //  lien-a : 5 sondes en échec (t = 315 … 375 s, durée 5 s = délai d'attente) puis 15 réussies (10 à 0,2 s, 5 à 0,5 s).
  //  lien-b : toutes réussies, 0,05 s.
  //  « externe » : job qui n'est pas une liaison d'opérateur : ne doit produire aucune sortie.
  const SERIES = [
    ['probe_success', 'liaisons-interieur', 'lien-a', '1x19 1 0x4 1x14'],
    ['probe_duration_seconds', 'liaisons-interieur', 'lien-a', '0.2x19 0.2 5x4 0.2x9 0.5x4'],
    ['probe_success', 'liaisons-interieur', 'lien-b', '1x40'],
    ['probe_duration_seconds', 'liaisons-interieur', 'lien-b', '0.05x40'],
    ['probe_success', 'blackbox-externe', 'ailleurs', '0x40'],
    ['probe_duration_seconds', 'blackbox-externe', 'ailleurs', '9x40'],
  ] as const;
  const etiq = (job: string, liaison: string): string =>
    `job="${job}",instance="http://${liaison}/",liaison="${liaison}",point_de_vue="interieur"`;
  const essai = {
    rule_files: ['/regles/autonomie.yml'],
    evaluation_interval: '15s',
    tests: [
      {
        interval: '15s',
        input_series: SERIES.map(([nom, job, l, values]) => ({ series: `${nom}{${etiq(job, l)}}`, values })),
        promql_expr_test: [
          {
            expr: 'liaison:perte_ratio:5m',
            eval_time: '10m',
            exp_samples: [
              // lien-a : 5 échecs sur 20 sondes = 0,25 ; lien-b : aucun échec = 0.
              { labels: `liaison:perte_ratio:5m{${etiq('liaisons-interieur', 'lien-a')}}`, value: 0.25 },
              { labels: `liaison:perte_ratio:5m{${etiq('liaisons-interieur', 'lien-b')}}`, value: 0 },
            ],
          },
          {
            expr: 'liaison:latence_secondes:5m',
            eval_time: '10m',
            exp_samples: [
              // lien-a : moyenne des SEULES sondes réussies = (10 × 0,2 + 5 × 0,5) / 15 = 0,3 (les 5 échecs à 5 s sont écartés ;
              // moyenne de toutes les sondes = 1,5). lien-b : 0,05.
              { labels: `liaison:latence_secondes:5m{${etiq('liaisons-interieur', 'lien-a')}}`, value: 0.3 },
              { labels: `liaison:latence_secondes:5m{${etiq('liaisons-interieur', 'lien-b')}}`, value: 0.05 },
            ],
          },
        ],
      },
    ],
  };

  it('OBS-10 : perte 0,25 et latence 0,3 s pour la liaison qui a perdu 5 sondes sur 20 ; 0 et 0,05 s pour la saine ; un job étranger n’en produit pas (mutation « perte inversée, latence ×10 » : rouge)', () => {
    const r = promtool('liaisons-valeur', essai);
    expect(r.sortie).toMatch(/SUCCESS/);
    expect(r.code).toBe(0);
  }, 180_000);

  it('OBS-10 : le tableau liaisons.json affiche les deux règles en valeur — panneau « perte (0 à 1) » = liaison:perte_ratio:5m, panneau « latence (s) » = liaison:latence_secondes:5m, chacune définie par une règle du dépôt', () => {
    const d = JSON.parse(readFileSync(join(CONF, 'grafana/tableaux/liaisons.json'), 'utf8')) as {
      uid: string;
      panels: { title: string; targets: { expr: string }[] }[];
    };
    expect(d.uid).toBe('souverain-liaisons');
    const exprDe = (debut: string): string[] =>
      d.panels.filter((p) => p.title.startsWith(debut)).flatMap((p) => p.targets.map((t) => t.expr));
    expect(exprDe('Perte par liaison sur 5 min (0 à 1)')).toEqual(['liaison:perte_ratio:5m']);
    expect(exprDe('Latence moyenne des sondes réussies sur 5 min (s)')).toEqual(['liaison:latence_secondes:5m']);
    const regles = (
      parse(readFileSync(join(CONF, 'prometheus/regles-autonomie/autonomie.yml'), 'utf8')) as {
        groups: { rules: { record?: string; expr: string }[] }[];
      }
    ).groups.flatMap((g) => g.rules);
    const perte = regles.find((x) => x.record === 'liaison:perte_ratio:5m');
    const latence = regles.find((x) => x.record === 'liaison:latence_secondes:5m');
    // La règle de perte est un complément à 1 de la moyenne des succès ; celle de latence ne retient que les sondes réussies.
    expect(perte?.expr.replace(/\s+/g, ' ').trim()).toBe('1 - avg_over_time(probe_success{job=~"liaisons-.*"}[5m])');
    expect(latence?.expr.replace(/\s+/g, ' ').trim()).toBe(
      'sum_over_time((probe_duration_seconds{job=~"liaisons-.*"} * probe_success{job=~"liaisons-.*"})[5m:15s]) / sum_over_time(probe_success{job=~"liaisons-.*"}[5m:15s])',
    );
  });
});

describe('OBS-09 — l’alerte CollecteEnvironnementEnPanne (promtool) : collecte arrêtée → elle se déclenche après 3 min ; collecte régulière → jamais', () => {
  const INSTANCE = 'exporteur-energie:9100';
  const labels = { instance: INSTANCE, job: 'environnement-energie', severity: 'haute' };
  const annotations = {
    resume: `Les mesures d’environnement et d’énergie ne remontent plus (${INSTANCE}).`,
    ressource: INSTANCE,
    cause_probable:
      'Exporteur de capteurs, d’onduleur ou de groupe arrêté, liaison série ou réseau des capteurs coupée.',
    procedure: 'docs/exploitation/guides/mesures-divergentes.md',
  };
  const up = (job: string, values: string): { series: string; values: string } => ({
    series: `up{job="${job}",instance="${INSTANCE}"}`,
    values,
  });
  const alerte = (eval_time: string, feu: boolean): unknown => ({
    eval_time,
    alertname: 'CollecteEnvironnementEnPanne',
    exp_alerts: feu ? [{ exp_labels: labels, exp_annotations: annotations }] : [],
  });

  it('OBS-09 : collecte arrêtée à 6 min → pas d’alerte à 8 min (< 3 min), alerte à 10 min avec ses annotations', () => {
    const r = promtool('collecte-arretee', {
      rule_files: ['/regles/autonomie.yml'],
      evaluation_interval: '1m',
      tests: [
        {
          interval: '1m',
          input_series: [up('environnement-energie', '1x5 0x12')],
          alert_rule_test: [alerte('5m', false), alerte('8m', false), alerte('10m', true), alerte('15m', true)],
        },
      ],
    });
    expect(r.sortie).toMatch(/SUCCESS/);
    expect(r.code).toBe(0);
  }, 180_000);

  it('OBS-09 : collecte régulière, panne d’une minute, ou autre job en panne → aucune alerte', () => {
    const r = promtool('collecte-reguliere', {
      rule_files: ['/regles/autonomie.yml'],
      evaluation_interval: '1m',
      tests: [
        {
          interval: '1m',
          input_series: [up('environnement-energie', '1x20')],
          alert_rule_test: [alerte('10m', false), alerte('20m', false)],
        },
        {
          interval: '1m',
          // 2 minutes sans collecte puis retour : sous les 3 minutes exigées.
          input_series: [up('environnement-energie', '1x5 0x1 1x10')],
          alert_rule_test: [alerte('7m', false), alerte('9m', false), alerte('14m', false)],
        },
        {
          interval: '1m',
          input_series: [up('autre-job', '0x20')],
          alert_rule_test: [alerte('10m', false), alerte('20m', false)],
        },
      ],
    });
    expect(r.sortie).toMatch(/SUCCESS/);
    expect(r.code).toBe(0);
  }, 180_000);
});

describe('OBS-10 — debit_vers_metriques.py publie le MINIMUM des séries d’une liaison (PRF-04), jamais le maximum ni la première', () => {
  const iperf = (mbps: number): string =>
    JSON.stringify({ end: { sum_received: { bits_per_second: mbps * 1e6 }, sum_sent: { bits_per_second: 9e9 } } });

  it('OBS-10 : deux séries de planchers différents → la plus basse ; la série en échec est écartée (pas un zéro) ; une liaison sans série valide n’a pas de ligne', () => {
    const d = mkdtempSync(join(tmpdir(), 'h19-debit-'));
    const ecrire = (nom: string, contenu: string): void => {
      writeFileSync(join(d, nom), contenu);
    };
    // lien-a : la première série est la plus BASSE (distingue « minimum » de « dernière ») ; lien-b : la plus basse est au milieu.
    ecrire('lien-a-1.json', iperf(20));
    ecrire('lien-a-2.json', iperf(50));
    ecrire('lien-a-3.json', JSON.stringify({ error: 'unable to connect', end: {} })); // écartée : ni 0 ni minimum
    ecrire('lien-b-1.json', iperf(80));
    ecrire('lien-b-2.json', iperf(30));
    ecrire('lien-b-3.json', iperf(60));
    ecrire('lien-c-1.json', JSON.stringify({ error: 'refus', end: {} })); // aucune série valide
    const sortie = join(d, 'liaison_debit.prom');
    const r = execFileSync(
      'python3',
      [
        '-I',
        join(CONF, 'autonomie/debit_vers_metriques.py'),
        '--dossier',
        d,
        '--point-de-vue',
        'interieur',
        '--sens',
        'montant',
        '--sortie',
        sortie,
      ],
      { encoding: 'utf8', stdio: 'pipe' },
    );
    expect(r).toBe('');
    const texte = readFileSync(sortie, 'utf8');
    const lignes = texte.split('\n').filter((l) => l.startsWith('liaison_debit_mbps{'));
    expect(lignes).toEqual([
      'liaison_debit_mbps{liaison="lien-a",point_de_vue="interieur",sens="montant"} 20.000000',
      'liaison_debit_mbps{liaison="lien-b",point_de_vue="interieur",sens="montant"} 30.000000',
    ]);
    expect(texte).not.toContain('lien-c');
  });
});

describe('OBS-11 — le rapport mensuel publie le statut DIVERGENT d’un recoupement (Prometheus SIMULÉ : la décision du rapport, pas la règle)', () => {
  let serveur: Server;
  let url = '';
  /** Écarts servis par grandeur (une valeur par série) ; toute autre requête renvoie un résultat vide (« non mesuré »). */
  let ecarts: Record<string, number[]> = {};
  beforeAll(async () => {
    serveur = createServer((req, rep) => {
      const q = new URL(req.url ?? '/', 'http://x').searchParams.get('query') ?? '';
      const m = /^recoupement:ecart:(\w+)$/.exec(q);
      const valeurs = m?.[1] === undefined ? [] : (ecarts[m[1]] ?? []);
      rep.writeHead(200, { 'content-type': 'application/json' });
      rep.end(
        JSON.stringify({
          status: 'success',
          data: {
            resultType: 'vector',
            result: valeurs.map((v, i) => ({ metric: { ressource: `r${String(i)}` }, value: [0, String(v)] })),
          },
        }),
      );
    });
    await new Promise<void>((ok) => serveur.listen(0, '127.0.0.1', ok));
    url = `http://127.0.0.1:${String((serveur.address() as { port: number }).port)}`;
  });
  afterAll(() => {
    serveur.close();
  });

  const rapport = async (...a: string[]): Promise<string> =>
    (
      await execFileP(
        'python3',
        ['-I', join(CONF, 'rapport_mensuel.py'), '--prometheus', url, '--fenetre', '30d', ...a],
        {
          encoding: 'utf8',
          timeout: 60_000,
        },
      )
    ).stdout;
  const recoupements = async (): Promise<{ grandeur: string; statut: string; ecart_max?: number }[]> =>
    (JSON.parse(await rapport('--json-complet')) as { recoupements: { grandeur: string; statut: string }[] })
      .recoupements;

  it('OBS-11 : un écart au-dessus de la tolérance (le PIRE de plusieurs séries) est DIVERGENT, à la tolérance il est concordant, sans série il est « non mesuré »', async () => {
    // Tolérances du modèle : consommation 0,1 (relatif) ; température 3 °C ; batterie 5 points.
    ecarts = { energie_consommee: [0.02, 0.25], local_temperature: [1, 3.5], batterie_charge: [5] };
    const r = await recoupements();
    const par = (g: string): { statut: string; ecart_max?: number } => {
      const x = r.find((y) => y.grandeur === g);
      if (x === undefined) throw new Error(`grandeur absente : ${g}`);
      return x;
    };
    expect(par('energie_consommee')).toMatchObject({ statut: 'DIVERGENT', ecart_max: 0.25 });
    expect(par('local_temperature')).toMatchObject({ statut: 'DIVERGENT', ecart_max: 3.5 });
    expect(par('batterie_charge')).toMatchObject({ statut: 'concordant', ecart_max: 5 }); // à la tolérance : concordant
    ecarts = { energie_consommee: [0.05], local_temperature: [2.9], batterie_charge: [5.0001] };
    const s = await recoupements();
    expect(s.map((x) => [x.grandeur, x.statut])).toEqual([
      ['energie_consommee', 'concordant'],
      ['local_temperature', 'concordant'],
      ['batterie_charge', 'DIVERGENT'],
    ]);
    ecarts = {};
    expect((await recoupements()).map((x) => x.statut)).toEqual(['non mesuré', 'non mesuré', 'non mesuré']);
  }, 120_000);

  it('OBS-11 : le rapport imprimé affiche DIVERGENT dans le tableau de recoupement', async () => {
    ecarts = { energie_consommee: [0.4], local_temperature: [0.1], batterie_charge: [0.1] };
    const md = await rapport();
    expect(md).toMatch(/\| energie_consommee \| 0\.4 \| 0\.1 fraction \| DIVERGENT \|/);
    expect(md).toMatch(/\| local_temperature \| 0\.1 \| 3 °C \| concordant \|/);
    expect(md).toMatch(/\| batterie_charge \| 0\.1 \| 5 points \| concordant \|/);
  }, 120_000);
});
