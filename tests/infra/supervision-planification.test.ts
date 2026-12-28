/**
 * T3-05 — OBS-05 : le rapport mensuel de disponibilité par classe est PLANIFIÉ (minuterie systemd mensuelle) et
 * la tâche planifiée produit réellement le rapport. Sans Docker : le script de calcul (rapport_mensuel.py) est
 * exécuté tel quel contre un faux Prometheus local ; les unités sont vérifiées par systemd-analyze.
 * Non vérifié : l'exécution par un systemd réel sur la machine de supervision, et le rapport sur 30 jours réels.
 */
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const SUP = join(R, 'infra/supervision');
/** Exécution asynchrone : le faux Prometheus tourne dans ce processus et doit pouvoir répondre. */
const lancer = (env: Record<string, string>): Promise<{ status: number; stderr: string }> =>
  new Promise((ok) => {
    execFile(join(SUP, 'rapport-mensuel.sh'), [], { encoding: 'utf8', env }, (e, _sortie, stderr) => {
      ok({ status: e === null ? 0 : typeof e.code === 'number' ? e.code : -1, stderr });
    });
  });

const timer = readFileSync(join(SUP, 'systemd/rapport-mensuel.timer'), 'utf8');
const service = readFileSync(join(SUP, 'systemd/rapport-mensuel.service'), 'utf8');

/** Valeurs d'une clé d'unité (sans les commentaires). */
const valeurs = (unite: string, cle: string): string[] =>
  unite
    .split('\n')
    .filter((l) => !l.startsWith('#'))
    .map((l) => /^([A-Za-z]+)=(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && m[1] === cle)
    .map((m) => m[2] ?? '');

describe('OBS-05 — planification mensuelle du rapport de disponibilité', () => {
  let prom: Server;
  let urlProm = '';
  let dossier = '';
  beforeAll(async () => {
    dossier = mkdtempSync(join(tmpdir(), 'h8-obs05-'));
    prom = createServer((_req, rep) => {
      rep.writeHead(200, { 'content-type': 'application/json' });
      rep.end(
        JSON.stringify({
          status: 'success',
          data: { resultType: 'vector', result: [{ metric: { classe: 'bronze' }, value: [0, '0.995'] }] },
        }),
      );
    });
    await new Promise<void>((ok) => prom.listen(0, '127.0.0.1', ok));
    urlProm = `http://127.0.0.1:${String((prom.address() as { port: number }).port)}`;
  });
  afterAll(() => {
    prom.close();
    rmSync(dossier, { recursive: true, force: true });
  });

  it('OBS-05 : la minuterie est mensuelle (le 1er de chaque mois), rattrapée si manquée, et vise le service du rapport', () => {
    expect(valeurs(timer, 'Persistent')).toEqual(['true']);
    expect(valeurs(timer, 'Unit')).toEqual(['rapport-mensuel.service']);
    expect(valeurs(timer, 'WantedBy')).toEqual(['timers.target']);
    const cal = valeurs(timer, 'OnCalendar');
    expect(cal).toHaveLength(1);
    const r = spawnSync('systemd-analyze', ['calendar', '--iterations=14', cal[0] ?? ''], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const dates = [...r.stdout.matchAll(/(?:Next elapse|Iteration #\d+): \w{3} (\d{4})-(\d{2})-(\d{2}) /g)].map(
      (m) => [Number(m[1]), Number(m[2]), Number(m[3])] as const,
    );
    expect(dates).toHaveLength(14);
    // Toujours le 1er du mois, et chaque mois de la suite : ni mois sauté, ni deux fois le même.
    for (const [i, [a, m, j]] of dates.entries()) {
      expect(j, `échéance ${String(i)}`).toBe(1);
      if (i > 0) {
        const [pa = 0, pm = 0] = dates[i - 1] ?? [];
        expect(a * 12 + m - (pa * 12 + pm), `échéance ${String(i)} : mois consécutifs`).toBe(1);
      }
    }
  });

  it('OBS-05 : le service est un one-shot qui lance le script livré (existant, exécutable), sans élever de droits', () => {
    expect(valeurs(service, 'Type')).toEqual(['oneshot']);
    const exec = valeurs(service, 'ExecStart');
    expect(exec).toHaveLength(1);
    expect(exec[0]?.endsWith('/supervision/rapport-mensuel.sh')).toBe(true);
    const script = join(SUP, 'rapport-mensuel.sh');
    expect(existsSync(script)).toBe(true);
    expect(statSync(script).mode & 0o111, 'script exécutable').not.toBe(0);
    expect(existsSync(join(SUP, 'rapport_mensuel.py'))).toBe(true);
    expect(existsSync(join(SUP, 'objectifs-classes.json'))).toBe(true);
    expect(valeurs(service, 'NoNewPrivileges')).toEqual(['yes']);
    expect(valeurs(service, 'DynamicUser')).toEqual(['yes']);
    // Le dossier des rapports du service est celui que le script écrit.
    expect(valeurs(service, 'StateDirectory')).toEqual(['souverain/rapports']);
    expect(valeurs(service, 'Environment')).toContain('SOUVERAIN_RAPPORTS_DIR=/var/lib/souverain/rapports');
    expect(valeurs(service, 'Environment').some((e) => e.startsWith('SOUVERAIN_PROMETHEUS_URL=http'))).toBe(true);
  });

  it('OBS-05 : systemd-analyze accepte la minuterie et le service (seul le script, absent de cette machine, est signalé)', () => {
    const r = spawnSync(
      'systemd-analyze',
      ['verify', join(SUP, 'systemd/rapport-mensuel.service'), join(SUP, 'systemd/rapport-mensuel.timer')],
      { encoding: 'utf8', cwd: tmpdir() },
    );
    const autres = `${r.stdout}${r.stderr}`
      .split('\n')
      .filter((l) => l.trim() !== '' && !/rapport-mensuel\.sh is not executable: No such file/.test(l));
    expect(autres).toEqual([]);
  });

  it('OBS-05 : la tâche planifiée écrit le rapport du mois (fichier daté, tableau par classe, objectifs du TDR) ', async () => {
    const r = await lancer({
      PATH: process.env['PATH'] ?? '',
      SOUVERAIN_PROMETHEUS_URL: urlProm,
      SOUVERAIN_RAPPORTS_DIR: dossier,
    });
    expect(r.status, r.stderr).toBe(0);
    const mois = new Date().toISOString().slice(0, 7);
    expect(readdirSync(dossier)).toEqual([`rapport-${mois}.md`]);
    const rapport = readFileSync(join(dossier, `rapport-${mois}.md`), 'utf8');
    expect(rapport).toContain('# Rapport de service — fenêtre 30d');
    // 30 j = 2 592 000 s : 0,5 % d'indisponibilité = 12 960 s ; budget de 1 % (objectif 99 %) = 25 920 s.
    expect(rapport).toMatch(/\| bronze \| 99\.0 % \| 99\.5 % \| 12960\.0 s \| 25920\.0 s \| 50\.0 % \|/);
    expect(statSync(join(dossier, `rapport-${mois}.md`)).mode & 0o777).toBe(0o644);
  });

  it('OBS-05 : Prometheus injoignable → la tâche échoue (code non nul) et ne laisse aucun rapport, vide ou tronqué', async () => {
    const vide = mkdtempSync(join(tmpdir(), 'h8-obs05-vide-'));
    try {
      const r = await lancer({
        PATH: process.env['PATH'] ?? '',
        SOUVERAIN_PROMETHEUS_URL: 'http://127.0.0.1:9',
        SOUVERAIN_RAPPORTS_DIR: vide,
      });
      expect(r.status).not.toBe(0);
      expect(readdirSync(vide)).toEqual([]);
    } finally {
      rmSync(vide, { recursive: true, force: true });
    }
  });

  it('OBS-05 : sans adresse de Prometheus ou sans dossier, la tâche refuse de démarrer (aucune valeur inventée)', async () => {
    for (const manquante of ['SOUVERAIN_PROMETHEUS_URL', 'SOUVERAIN_RAPPORTS_DIR']) {
      const complet: Record<string, string> = {
        PATH: process.env['PATH'] ?? '',
        SOUVERAIN_PROMETHEUS_URL: urlProm,
        SOUVERAIN_RAPPORTS_DIR: dossier,
      };
      const r = await lancer(Object.fromEntries(Object.entries(complet).filter(([k]) => k !== manquante)));
      expect(r.status, manquante).not.toBe(0);
      expect(r.stderr).toContain(manquante);
    }
  });
});
