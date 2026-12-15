/**
 * T3-13 — SEC-04 (délais de correctifs mesurés, alerte sur dépassement) et SEC-12 (détection à l'exécution, Falco).
 * SEC-04 : calcul sur des données RÉELLES du dépôt (rapport d'osv-scanner du 2026-12-14 sur package-lock.json,
 * extrait réel du catalogue CISA KEV) ; alerte vérifiée sur un Prometheus réel (conteneurs sec13-*).
 * SEC-12 : les règles sont chargées et validées par Falco 0.45.2 réel. La détection d'un événement RÉEL n'est PAS
 * vérifiée : le pilote eBPF de Falco ne démarre pas dans ce banc (CAP_SYS_RESOURCE absent, setrlimit refusé) —
 * aucun événement n'est simulé.
 * Lancement : flock /tmp/grappe.lock npx vitest run tests/securite/correctifs-detection.test.ts (conteneurs sec13-*).
 * SEC13_REGLES / SEC13_FALCO : fichiers de règles, pour les essais d'injection de défaut.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const R = new URL('../../', import.meta.url).pathname;
const SCRIPT = join(R, 'infra/securite/correctifs/delais_correctifs.py');
const REGLES_CORRECTIFS = process.env['SEC13_REGLES'] ?? join(R, 'infra/securite/correctifs/regles.yml');
const FALCO_DIR = process.env['SEC13_FALCO'] ?? join(R, 'infra/securite/falco');
const OSV = join(R, 'tests/securite/fixtures/osv-depot-2026-12-14.json');
const KEV = join(R, 'tests/securite/fixtures/kev-extrait-2026-12-14.json');
const IMG = {
  falco:
    'mirror.gcr.io/falcosecurity/falco:0.45.2@sha256:1562a643953f938e02f47319b5214d93a235f11f646d60e9b8a516fd5a64698e',
  prom: 'mirror.gcr.io/prom/prometheus:v3.16.0@sha256:e04987641b57704f408e31f6373ba4138ecf27cb4a165d24aabb6c38fddd0f06',
  busybox:
    'mirror.gcr.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec',
};
const tmp = mkdtempSync(join(tmpdir(), 'sec13-'));

interface Ligne {
  id: string;
  classe: string;
  exploitee: boolean;
  depassement: boolean;
  age_secondes: number;
  echeance: string;
}
const calculer = (osv: string, maintenant: string, extra: string[] = []): { code: number; lignes: Ligne[] } => {
  const r = spawnSync('python3', ['-I', SCRIPT, '--osv', osv, '--maintenant', maintenant, ...extra], {
    encoding: 'utf8',
  });
  return { code: r.status ?? -1, lignes: JSON.parse(r.stdout) as Ligne[] };
};
const osvSynthetique = (score: string, publiee: string, aliases: string[] = []): string => {
  const f = join(tmp, `osv-${score}-${publiee.slice(0, 10)}-${String(aliases.length)}.json`);
  writeFileSync(
    f,
    JSON.stringify({
      results: [
        {
          packages: [
            {
              package: { name: 'paquet-essai', version: '1.0.0' },
              groups: [{ ids: ['GHSA-essai'], max_severity: score }],
              vulnerabilities: [{ id: 'GHSA-essai', aliases, published: publiee }],
            },
          ],
        },
      ],
    }),
  );
  return f;
};

describe('SEC-04 — délais de correctifs mesurés sur les données réelles du dépôt', () => {
  it('SEC-04 : rapport réel d’osv-scanner (minimatch, faible, publiée le 2026-12-04) : classe mensuelle, âge mesuré, aucun dépassement', () => {
    const { code, lignes } = calculer(OSV, '2026-12-14T00:00:00Z');
    expect(code).toBe(0);
    expect(lignes).toHaveLength(1);
    expect(lignes[0]).toMatchObject({
      id: 'GHSA-3924-r96c-gp9w',
      classe: 'mensuel',
      depassement: false,
      exploitee: false,
    });
    expect(lignes[0]?.age_secondes).toBe(
      Math.round((Date.parse('2026-12-14T00:00:00Z') - Date.parse('2026-12-04T21:52:16Z')) / 1000),
    );
    expect(lignes[0]?.echeance).toContain('2027-01-31T23:59:59');
  });

  it('SEC-04 : défaut injecté — même rapport réel jugé après la fenêtre mensuelle : dépassement détecté, code 1', () => {
    const { code, lignes } = calculer(OSV, '2027-02-01T00:00:00Z');
    expect(code).toBe(1);
    expect(lignes[0]?.depassement).toBe(true);
  });

  it('SEC-04 : bornes 72 h (critique exploitée), 7 j (critique), 30 j (élevée) : dépassement à la seconde près', () => {
    const pub = '2026-12-01T00:00:00Z';
    const kev = ['--kev', KEV];
    const exploitee = osvSynthetique('9.8', pub, ['CVE-2026-140097']); // alias présent dans l'extrait réel de la KEV
    expect(calculer(exploitee, '2026-12-04T00:00:00Z', kev).lignes[0]).toMatchObject({
      classe: '72h',
      exploitee: true,
      depassement: false,
    });
    expect(calculer(exploitee, '2026-12-04T00:00:01Z', kev).lignes[0]?.depassement).toBe(true);
    const critique = osvSynthetique('9.8', pub);
    expect(calculer(critique, '2026-12-04T00:00:01Z', kev).lignes[0]).toMatchObject({
      classe: '7j',
      exploitee: false,
      depassement: false,
    });
    expect(calculer(critique, '2026-12-08T00:00:00Z', kev).lignes[0]?.depassement).toBe(false);
    expect(calculer(critique, '2026-12-08T00:00:01Z', kev).lignes[0]?.depassement).toBe(true);
    const elevee = osvSynthetique('7.5', pub);
    expect(calculer(elevee, '2026-12-31T00:00:00Z').lignes[0]).toMatchObject({ classe: '30j', depassement: false });
    expect(calculer(elevee, '2026-12-31T00:00:01Z').lignes[0]?.depassement).toBe(true);
  });

  it('SEC-04 : bornes de score — 9,0 est critique, 8,9 élevée ; 7,0 est élevée, 6,9 mensuelle', () => {
    const pub = '2026-12-01T00:00:00Z';
    const classe = (s: string): unknown => calculer(osvSynthetique(s, pub), '2026-12-02T00:00:00Z').lignes[0]?.classe;
    expect(classe('9.0')).toBe('7j');
    expect(classe('8.9')).toBe('30j');
    expect(classe('7.0')).toBe('30j');
    expect(classe('6.9')).toBe('mensuel');
  });

  it('SEC-04 : une faille corrigée à temps n’est pas en dépassement ; corrigée trop tard, elle l’est (délai mesuré à la date d’application)', () => {
    const f = osvSynthetique('9.8', '2026-12-01T00:00:00Z');
    const reg = (d: string): string => {
      const p = join(tmp, `reg-${d.slice(0, 10)}.json`);
      writeFileSync(p, JSON.stringify({ 'GHSA-essai': d }));
      return p;
    };
    const ok = calculer(f, '2027-06-01T00:00:00Z', ['--appliques', reg('2026-12-05T00:00:00Z')]);
    expect(ok.lignes[0]).toMatchObject({ depassement: false, age_secondes: 4 * 86400 });
    expect(calculer(f, '2027-06-01T00:00:00Z', ['--appliques', reg('2026-12-09T00:00:00Z')]).code).toBe(1);
  });
});

describe('SEC-04 — alerte sur dépassement, sur un Prometheus réel', () => {
  const docker = (...a: string[]): string => execFileSync('docker', a, { encoding: 'utf8', stdio: 'pipe' }).trim();
  const nettoyer = (): void => {
    spawnSync('docker', ['rm', '-f', 'sec13-metriques', 'sec13-prom'], { stdio: 'ignore' });
    spawnSync('docker', ['network', 'rm', 'sec13-net'], { stdio: 'ignore' });
  };
  afterAll(nettoyer);

  const essai = async (maintenant: string): Promise<{ alertes: string[]; regles: number }> => {
    nettoyer();
    const dossier = mkdtempSync(join(tmpdir(), 'sec13-m-'));
    const metriques = join(dossier, 'metrics');
    const r = spawnSync('python3', ['-I', SCRIPT, '--osv', OSV, '--maintenant', maintenant, '--metriques', metriques], {
      encoding: 'utf8',
    });
    expect([0, 1]).toContain(r.status);
    const cfg = join(dossier, 'prometheus.yml');
    writeFileSync(
      cfg,
      [
        'global: { scrape_interval: 2s, evaluation_interval: 2s }',
        'rule_files: [/etc/prometheus/regles.yml]',
        'scrape_configs:',
        '  - job_name: correctifs',
        '    fallback_scrape_protocol: PrometheusText1.0.0',
        '    static_configs: [{ targets: ["sec13-metriques:80"] }]',
      ].join('\n'),
    );
    docker('network', 'create', 'sec13-net');
    docker(
      'run',
      '-d',
      '--name',
      'sec13-metriques',
      '--network',
      'sec13-net',
      '-v',
      `${dossier}:/www:ro`,
      IMG.busybox,
      'httpd',
      '-f',
      '-p',
      '80',
      '-h',
      '/www',
    );
    docker(
      'run',
      '-d',
      '--name',
      'sec13-prom',
      '--network',
      'sec13-net',
      '-v',
      `${cfg}:/etc/prometheus/prometheus.yml:ro`,
      '-v',
      `${REGLES_CORRECTIFS}:/etc/prometheus/regles.yml:ro`,
      IMG.prom,
      '--config.file=/etc/prometheus/prometheus.yml',
      '--storage.tsdb.path=/tmp/p',
    );
    let dernier = { alertes: [] as string[], regles: 0 };
    for (let i = 0; i < 40; i++) {
      await new Promise((r2) => setTimeout(r2, 2000));
      const q = spawnSync(
        'docker',
        ['exec', 'sec13-prom', 'wget', '-q', '-O-', 'http://localhost:9090/api/v1/alerts'],
        { encoding: 'utf8' },
      );
      const g = spawnSync('docker', ['exec', 'sec13-prom', 'wget', '-q', '-O-', 'http://localhost:9090/api/v1/rules'], {
        encoding: 'utf8',
      });
      if (q.status !== 0 || g.status !== 0) continue;
      const alertes = (
        JSON.parse(q.stdout) as { data: { alerts: { labels: Record<string, string>; state: string }[] } }
      ).data.alerts
        .filter((a) => a.state === 'firing')
        .map((a) => [a.labels['alertname'] ?? '', a.labels['id'] ?? ''].join(':'));
      const regles = (JSON.parse(g.stdout) as { data: { groups: { rules: unknown[] }[] } }).data.groups.flatMap(
        (x) => x.rules,
      ).length;
      dernier = { alertes, regles };
      if (regles > 0 && (alertes.length > 0 || i > 12)) break;
    }
    return dernier;
  };

  it('SEC-04 : la règle est chargée par Prometheus ; dans les délais, aucune alerte ; dépassement des données réelles : alerte CorrectifEnRetard', async () => {
    const ok = await essai('2026-12-14T00:00:00Z');
    expect(ok.regles).toBe(1);
    expect(ok.alertes).toEqual([]);
    const retard = await essai('2027-02-01T00:00:00Z');
    expect(retard.alertes).toEqual(['CorrectifEnRetard:GHSA-3924-r96c-gp9w']);
  }, 400_000);

  it('SEC-04 : la règle d’alerte porte gravité, ressource et cause probable', () => {
    const regle = (
      parse(readFileSync(REGLES_CORRECTIFS, 'utf8')) as {
        groups: { rules: { alert: string; labels: { severity: string }; annotations: Record<string, string> }[] }[];
      }
    ).groups[0]?.rules[0];
    expect(regle?.alert).toBe('CorrectifEnRetard');
    expect(regle?.labels.severity).toBe('haute');
    for (const c of ['resume', 'ressource', 'cause_probable', 'procedure'])
      expect(regle?.annotations[c], c).toBeTruthy();
  });
});

describe('SEC-12 — règles de détection à l’exécution validées par Falco 0.45.2 réel', () => {
  const valider = (dossier: string): { code: number; sortie: string } => {
    const r = spawnSync(
      'docker',
      ['run', '--rm', '-v', `${dossier}:/r:ro`, IMG.falco, 'falco', '-V', '/r/regles-souverainnet.yaml'],
      { encoding: 'utf8' },
    );
    return { code: r.status ?? -1, sortie: `${r.stdout}${r.stderr}` };
  };
  const regles = (dossier: string): { rule?: string; condition?: string; tags?: string[]; priority?: string }[] =>
    (parse(readFileSync(join(dossier, 'regles-souverainnet.yaml'), 'utf8')) as { rule?: string }[]).filter(
      (x) => x.rule !== undefined,
    );

  it('SEC-12 : Falco charge sans erreur les règles (shell, secrets, écriture hors volumes, connexion sortante) avec champs et opérateurs valides', () => {
    const v = valider(FALCO_DIR);
    expect(v.sortie).toContain('regles-souverainnet.yaml: Ok');
    expect(v.code).toBe(0);
  });

  it('SEC-12 : les quatre comportements du TDR ont chacun une règle étiquetée, de priorité au moins WARNING', () => {
    const r = regles(FALCO_DIR);
    for (const t of ['shell', 'secrets', 'ecriture', 'reseau']) {
      const x = r.filter((y) => y.tags?.includes(t) && y.tags.includes('sec-12'));
      expect(x, t).toHaveLength(1);
      expect(['WARNING', 'ERROR', 'CRITICAL', 'ALERT', 'EMERGENCY']).toContain(x[0]?.priority);
    }
    expect(r.find((y) => y.tags?.includes('shell'))?.condition).toMatch(/execve/);
    expect(r.find((y) => y.tags?.includes('secrets'))?.condition).toMatch(/souverain_dossiers_secrets/);
  });

  it('SEC-12 : défaut injecté — une règle au champ inexistant est refusée par Falco (l’essai échoue)', () => {
    const d = mkdtempSync(join(tmpdir(), 'sec13-f-'));
    writeFileSync(
      join(d, 'regles-souverainnet.yaml'),
      readFileSync(join(FALCO_DIR, 'regles-souverainnet.yaml'), 'utf8').replace(
        'proc.name in (souverain_interpreteurs)',
        'proc.nom in (souverain_interpreteurs)',
      ),
    );
    const v = valider(d);
    expect(v.code).not.toBe(0);
    expect(v.sortie).not.toContain('regles-souverainnet.yaml: Ok');
  });
});
