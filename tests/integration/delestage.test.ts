/**
 * T3-07 — INF-10, AUT-06 : délestage et démarrage étalé. Banc : PostgreSQL 18.6 RÉEL (ordre, configuration, arrêts, journal),
 * Prometheus RÉEL (image figée du banc de supervision, vraies règles BatterieSous40/20 de infra/supervision), conteneurs RÉELS
 * pour les services (ordre d'arrêt et de reprise lus dans les horodatages de Docker, indépendamment du moteur), volumes RÉELS
 * (aucune donnée perdue).
 * LA CHARGE DE LA BATTERIE EST SIMULÉE : sa valeur est ÉCRITE dans le capteur d'essai (infra/supervision/banc/capteur.sh) ; ces
 * essais prouvent le chemin (capteur → Prometheus → moteur → services) et l'ordre, PAS la mesure d'un onduleur ni la tenue
 * d'une vraie batterie : matériel, NON VÉRIFIÉ (ENG-07).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileTranscodage } from '../../apps/api/src/domaine/file-transcodage.js';
import { tourDelestage, type PortesDelestage } from '../../apps/api/src/domaine/delestage-moteur.js';
import type { ServiceDelestage } from '../../apps/api/src/domaine/delestage.js';
import { lireChargePrometheus } from '../../apps/api/src/infra/delestage-prometheus.js';
import { baseDeTest } from './base.js';

const R = new URL('../../', import.meta.url).pathname;
const P = 'h16-del';
const banc = readFileSync(join(R, 'infra/supervision/banc/banc.sh'), 'utf8');
const image = (nom: string): string => new RegExp(`^${nom}=(\\S+)`, 'm').exec(banc)?.[1] ?? '';
const PROM = image('PROM');
const BUSYBOX = image('BUSYBOX');
const docker = (...a: string[]): string => execFileSync('docker', a, { encoding: 'utf8', stdio: 'pipe' }).trim();

/** Services d'essai : conteneurs réels, une donnée écrite dans un volume nommé. */
const SERVICES: ServiceDelestage[] = [
  ['transcodage', 1, 'charge_non_prioritaire', null, false, [], 'n1'],
  ['site-statique', 2, 'application', 'statique', false, ['base-pg'], 'n2'],
  ['app-bronze', 3, 'application', 'bronze', false, ['base-pg'], 'n2'],
  ['app-argent', 4, 'application', 'argent', true, ['base-pg'], 'n2'],
  ['app-or', 5, 'application', 'or', true, ['base-pg'], 'n3'],
  ['passerelle', 6, 'passerelle', null, true, ['plan-controle'], 'n1'],
  ['plan-controle', 7, 'plan_controle', null, true, ['socle'], 'n1'],
  ['base-pg', 8, 'donnees', null, true, ['socle'], 'n3'],
  ['socle', 9, 'amorcage', null, true, [], 'n1'],
].map(([service, rang, categorie, classe, prioritaire, dependDe, noeud]) => ({
  service,
  rang,
  categorie,
  classe,
  prioritaire,
  dependDe,
  noeud,
})) as ServiceDelestage[];
const NOMS = SERVICES.map((s) => s.service);
const ORDRE_ARRET = [...SERVICES].sort((a, b) => a.rang - b.rang).map((s) => s.service);
const PRIORITAIRES = SERVICES.filter((s) => s.prioritaire).map((s) => s.service);
const NON_PRIORITAIRES = SERVICES.filter((s) => !s.prioritaire).map((s) => s.service);
const DELAI_MS = 1000;

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let dossier: string;
let urlProm = '';

const conteneur = (s: string): string => `${P}-svc-${s}`;
const pause = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
const capteur = (v: number): void => {
  docker('exec', `${P}-capteurs`, 'sh', '/capteur.sh', 'batterie_charge_pourcent', 'onduleur-1', String(v));
};
const lire = (): Promise<number> => lireChargePrometheus(urlProm)();
async function attendre<T>(quoi: string, f: () => Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const fin = Date.now() + ms;
  for (;;) {
    try {
      const v = await f();
      if (v !== undefined && v !== false) return v;
    } catch {
      /* Prometheus pas encore prêt */
    }
    if (Date.now() > fin) throw new Error(`délai dépassé : ${quoi}`);
    await pause(300);
  }
}
/** Écrit la valeur du capteur d'essai et attend que Prometheus la voie (collecte à 1 s). */
async function simuler(v: number): Promise<void> {
  capteur(v);
  await attendre(`Prometheus voit ${String(v)}`, async () => (await lire()) === v);
}
interface EtatConteneur {
  enCours: boolean;
  demarre: number;
  arrete: number;
}
function etat(s: string): EtatConteneur {
  const [run, deb, fin] = docker(
    'inspect',
    '-f',
    '{{.State.Running}}|{{.State.StartedAt}}|{{.State.FinishedAt}}',
    conteneur(s),
  ).split('|');
  return { enCours: run === 'true', demarre: Date.parse(deb ?? ''), arrete: Date.parse(fin ?? '') };
}
const enCours = (): string[] => NOMS.filter((s) => etat(s).enCours).sort();
interface Appel {
  type: 'arreter' | 'demarrer';
  service: string;
  t: number;
}
const appels: Appel[] = [];
function portes(surDemarrage?: (n: number, s: ServiceDelestage) => Promise<void>): PortesDelestage {
  let demarres = 0;
  return {
    lireCharge: lire,
    pause,
    actions: {
      arreter: (s) => {
        appels.push({ type: 'arreter', service: s.service, t: performance.now() });
        docker('stop', '-t', '2', conteneur(s.service));
        return Promise.resolve();
      },
      demarrer: async (s) => {
        appels.push({ type: 'demarrer', service: s.service, t: performance.now() });
        docker('start', conteneur(s.service));
        demarres++;
        await surDemarrage?.(demarres, s);
      },
    },
  };
}
const journal = async (
  evenement?: string,
): Promise<{ evenement: string; service: string | null; charge: string | null }[]> =>
  (
    await pool.query<{ evenement: string; service: string | null; charge: string | null }>(
      `SELECT evenement, service, charge_pourcent::text AS charge FROM delestage_journal
        WHERE $1::text IS NULL OR evenement = $1 ORDER BY horodatage, id`,
      [evenement ?? null],
    )
  ).rows;
const arretesOuverts = async (): Promise<string[]> =>
  (await pool.query<{ service: string }>('SELECT service FROM delestage_arrets WHERE retabli_le IS NULL')).rows
    .map((r) => r.service)
    .sort();
const alerteProm = async (nom: string): Promise<boolean> => {
  const r = await fetch(`${urlProm}/api/v1/alerts`);
  const j = (await r.json()) as { data: { alerts: { labels: Record<string, string>; state: string }[] } };
  return j.data.alerts.some((a) => a.labels['alertname'] === nom && a.state === 'firing');
};

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
  await proprietaire.query(
    `INSERT INTO delestage_configuration (seuil_reduction_pourcent, seuil_arret_pourcent, hysteresis_pourcent, delai_demarrage_secondes)
     VALUES (40, 20, 5, $1)`,
    [DELAI_MS / 1000],
  );
  for (const s of SERVICES)
    await proprietaire.query(
      'INSERT INTO delestage_ordre (service, categorie, classe, prioritaire, rang, noeud, depend_de) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [s.service, s.categorie, s.classe, s.prioritaire, s.rang, s.noeud, s.dependDe],
    );
  // Banc : capteur d'essai + Prometheus réel (règles du dépôt), services réels.
  dossier = mkdtempSync(join(tmpdir(), 'h16-delestage-'));
  writeFileSync(
    join(dossier, 'prometheus.yml'),
    `global: { scrape_interval: 1s, scrape_timeout: 1s, evaluation_interval: 1s }
rule_files: [/etc/prometheus/regles/*.yml]
scrape_configs:
  - job_name: capteurs
    honor_labels: true
    fallback_scrape_protocol: PrometheusText1.0.0
    static_configs: [{ targets: ['${P}-capteurs:80'] }]
`,
  );
  docker('network', 'create', `${P}-net`);
  docker(
    'run', '-d', '--name', `${P}-capteurs`, '--network', `${P}-net`, '-v', `${join(R, 'infra/supervision/banc/capteur.sh')}:/capteur.sh:ro`,
    BUSYBOX, 'sh', '-c',
    'mkdir -p /www && printf "%s\\n" "batterie_charge_pourcent{ressource=\\"onduleur-1\\"} 100" > /www/metrics && exec httpd -f -p 80 -h /www',
  ); // prettier-ignore
  docker(
    'run', '-d', '--name', `${P}-prometheus`, '--network', `${P}-net`, '-p', '127.0.0.1::9090',
    '-v', `${join(dossier, 'prometheus.yml')}:/etc/prometheus/prometheus.yml:ro`,
    '-v', `${join(R, 'infra/supervision/prometheus/regles')}:/etc/prometheus/regles:ro`,
    PROM, '--config.file=/etc/prometheus/prometheus.yml', '--storage.tsdb.path=/tmp/prom',
  ); // prettier-ignore
  urlProm = `http://127.0.0.1:${docker('port', `${P}-prometheus`, '9090/tcp').split('\n')[0]?.split(':').pop() ?? ''}`;
  for (const s of NOMS) {
    docker('volume', 'create', `${P}-vol-${s}`);
    docker(
      'run', '-d', '--name', conteneur(s), '--network', `${P}-net`, '-v', `${P}-vol-${s}:/d`, BUSYBOX, 'sh', '-c',
      `[ -f /d/donnee ] || echo 'donnee-${s}' > /d/donnee; trap 'exit 0' TERM; while :; do sleep 1; done`,
    ); // prettier-ignore
  }
  await attendre('Prometheus lit la charge', async () => (await lire()) === 100, 60_000);
}, 180_000);

afterAll(async () => {
  for (const n of [...NOMS.map(conteneur), `${P}-prometheus`, `${P}-capteurs`]) {
    try {
      docker('rm', '-f', n);
    } catch {
      /* déjà absent */
    }
  }
  for (const v of NOMS.map((s) => `${P}-vol-${s}`)) {
    try {
      docker('volume', 'rm', v);
    } catch {
      /* déjà absent */
    }
  }
  try {
    docker('network', 'rm', `${P}-net`);
  } catch {
    /* déjà absent */
  }
  if (dossier) rmSync(dossier, { recursive: true, force: true });
  await fermer();
});

describe('délestage sur banc réel — charge de batterie SIMULÉE (capteur d’essai)', () => {
  it('INF-10 : les seuils du moteur sont ceux des alertes BatterieSous40 et BatterieSous20 du dépôt', () => {
    const regles = readFileSync(join(R, 'infra/supervision/prometheus/regles/alertes.yml'), 'utf8');
    expect(regles).toMatch(/alert: BatterieSous40[\s\S]*?expr: batterie_charge_pourcent >= 20 < 40/);
    expect(regles).toMatch(/alert: BatterieSous20[\s\S]*?expr: batterie_charge_pourcent < 20/);
  });

  it('INF-10 : charge normale — aucun geste', async () => {
    const b = await tourDelestage(pool, portes());
    expect(b.niveau).toBe(0);
    expect(b.arretes).toEqual([]);
    expect(enCours()).toEqual([...NOMS].sort());
    expect(await journal()).toEqual([]);
  }, 60_000);

  it('INF-10 : sous 40 % (BatterieSous40 réelle) seule la charge non prioritaire (transcodage) est réduite', async () => {
    await simuler(35);
    await attendre('BatterieSous40 en alerte', () => alerteProm('BatterieSous40'));
    const b = await tourDelestage(pool, portes());
    expect(b.arretes).toEqual(['transcodage']);
    expect(b.niveau).toBe(1);
    expect(enCours()).toEqual(NOMS.filter((s) => s !== 'transcodage').sort());
    expect((await journal('ARRET')).map((j) => [j.service, j.charge])).toEqual([['transcodage', '35.00']]);
    // un second tour à la même charge ne fait rien de plus (INV-07 : idempotence)
    expect((await tourDelestage(pool, portes())).arretes).toEqual([]);
  }, 60_000);

  it('INF-10 : sous 20 % (BatterieSous20 réelle) arrêt ordonné : ordre d’arrêt observé dans Docker = rang configuré, essentiels en dernier', async () => {
    await simuler(15);
    await attendre('BatterieSous20 en alerte', () => alerteProm('BatterieSous20'));
    const b = await tourDelestage(pool, portes());
    expect(b.niveau).toBe(2);
    expect(b.arretes).toEqual(ORDRE_ARRET.filter((s) => s !== 'transcodage'));
    expect(enCours()).toEqual([]);
    // Observé hors moteur : horodatages d'arrêt des conteneurs, dans l'ordre du rang (plan de contrôle, données puis socle en dernier).
    const observe = [...NOMS].sort((a, b2) => etat(a).arrete - etat(b2).arrete);
    expect(observe).toEqual(ORDRE_ARRET);
    expect(observe.slice(-3)).toEqual(['plan-controle', 'base-pg', 'socle']);
    expect(await arretesOuverts()).toEqual([...NOMS].sort());
  }, 90_000);

  it('AUT-06 : l’énergie revient sous le seuil de réduction — les prioritaires reprennent dans l’ordre inverse, étalés ; aucune charge non prioritaire ne démarre', async () => {
    await simuler(30);
    appels.length = 0;
    const b = await tourDelestage(pool, portes());
    const attendu = [...ORDRE_ARRET].reverse().filter((s) => PRIORITAIRES.includes(s));
    expect(b.repris).toEqual(attendu);
    expect(enCours()).toEqual([...PRIORITAIRES].sort());
    for (const s of NON_PRIORITAIRES) expect(etat(s).enCours, s).toBe(false);
    // ordre observé dans Docker, et démarrage étalé (≥ délai configuré entre deux démarrages)
    expect([...PRIORITAIRES].sort((x, y) => etat(x).demarre - etat(y).demarre)).toEqual(attendu);
    const d = appels.filter((a) => a.type === 'demarrer');
    for (let i = 1; i < d.length; i++)
      expect((d[i]?.t ?? 0) - (d[i - 1]?.t ?? 0), `écart ${String(i)}`).toBeGreaterThanOrEqual(DELAI_MS - 5);
    for (let i = 1; i < attendu.length; i++)
      expect(
        etat(attendu[i] ?? '').demarre - etat(attendu[i - 1] ?? '').demarre,
        `Docker ${String(i)}`,
      ).toBeGreaterThanOrEqual(DELAI_MS * 0.9);
    expect((await journal('ETALEMENT')).length).toBe(attendu.length - 1);
    expect([...new Set((await journal('REPRISE_DIFFEREE')).map((j) => j.service))].sort()).toEqual(
      [...NON_PRIORITAIRES].sort(),
    );
  }, 90_000);

  it('AUT-06 + INF-10 : au-dessus du seuil de réduction + marge, le reste reprend dans l’ordre inverse, étalé ; aucune donnée perdue', async () => {
    await simuler(60);
    appels.length = 0;
    const b = await tourDelestage(pool, portes());
    const attendu = [...ORDRE_ARRET].reverse().filter((s) => NON_PRIORITAIRES.includes(s));
    expect(b.repris).toEqual(attendu);
    expect(enCours()).toEqual([...NOMS].sort());
    expect(await arretesOuverts()).toEqual([]);
    const d = appels.filter((a) => a.type === 'demarrer');
    for (let i = 1; i < d.length; i++) expect((d[i]?.t ?? 0) - (d[i - 1]?.t ?? 0)).toBeGreaterThanOrEqual(DELAI_MS - 5);
    // aucune suppression de donnée : chaque volume garde sa donnée, écrite avant tout délestage
    for (const s of NOMS) expect(docker('exec', conteneur(s), 'cat', '/d/donnee'), s).toBe(`donnee-${s}`);
    // journal : un arrêt et une reprise par service, jamais d'effacement
    const j = await journal();
    for (const s of NOMS) {
      expect(j.filter((e) => e.evenement === 'ARRET' && e.service === s).length, `ARRET ${s}`).toBe(1);
      expect(j.filter((e) => e.evenement === 'REPRISE' && e.service === s).length, `REPRISE ${s}`).toBe(1);
    }
  }, 90_000);

  it('AUT-06 : démarrage conditionné à l’énergie — chute en pleine reprise : plus rien ne démarre, tour suivant : arrêt ordonné', async () => {
    await simuler(15);
    await tourDelestage(pool, portes());
    expect(enCours()).toEqual([]);
    await simuler(100);
    appels.length = 0;
    const b = await tourDelestage(
      pool,
      portes(async (n) => {
        if (n === 2) await simuler(10); // la batterie rechute après le deuxième démarrage
      }),
    );
    expect(b.repris).toEqual(['socle', 'base-pg']);
    expect(appels.filter((a) => a.type === 'demarrer').map((a) => a.service)).toEqual(['socle', 'base-pg']);
    expect(enCours()).toEqual(['base-pg', 'socle']);
    expect((await journal('REPRISE_DIFFEREE')).some((j) => j.service === 'plan-controle' && j.charge === '10.00')).toBe(
      true,
    );
    const c = await tourDelestage(pool, portes());
    expect(c.arretes).toEqual(['base-pg', 'socle']); // ordre d'arrêt : données avant socle
    expect(enCours()).toEqual([]);
    await simuler(100);
    await tourDelestage(pool, portes());
    expect(enCours()).toEqual([...NOMS].sort());
    for (const s of NOMS) expect(docker('exec', conteneur(s), 'cat', '/d/donnee'), s).toBe(`donnee-${s}`);
  }, 180_000);

  it('INF-10 : un arrêt qui échoue interrompt la suite (jamais un service plus essentiel avant un moins essentiel)', async () => {
    await simuler(15);
    const p = portes();
    const reel = p.actions.arreter.bind(p.actions);
    p.actions.arreter = async (s) => {
      if (s.service === 'app-bronze') throw new Error('arrêt refusé (essai)');
      await reel(s);
    };
    const b = await tourDelestage(pool, p);
    expect(b.arretes).toEqual(['transcodage', 'site-statique']);
    expect(enCours()).toEqual(NOMS.filter((s) => !['transcodage', 'site-statique'].includes(s)).sort());
    expect((await journal('ARRET_ECHEC')).map((j) => j.service)).toEqual(['app-bronze']);
    // rétablissement du banc pour la suite
    await tourDelestage(pool, portes());
    await simuler(100);
    await tourDelestage(pool, portes());
    expect(enCours()).toEqual([...NOMS].sort());
  }, 180_000);

  it('INF-10 : charge illisible — le moteur n’agit pas et le journal le dit', async () => {
    const avant = enCours();
    const b = await tourDelestage(pool, { ...portes(), lireCharge: lireChargePrometheus('http://127.0.0.1:1') });
    expect(b.charge).toBeNull();
    expect(enCours()).toEqual(avant);
    expect((await journal('CHARGE_ILLISIBLE')).length).toBeGreaterThan(0);
  }, 60_000);

  it('INF-10 : un ordre incohérent (essentiel arrêté avant les autres) est refusé en entier, sans geste', async () => {
    await simuler(15);
    await proprietaire.query("UPDATE delestage_ordre SET rang = 100 WHERE service = 'transcodage'");
    await proprietaire.query("UPDATE delestage_ordre SET rang = 1 WHERE service = 'socle'");
    await proprietaire.query("UPDATE delestage_ordre SET rang = 9 WHERE service = 'transcodage'");
    const avant = enCours();
    const b = await tourDelestage(pool, portes());
    expect(b.refus.some((m) => m.startsWith('ESSENTIEL_AVANT_LES_AUTRES'))).toBe(true);
    expect(enCours()).toEqual(avant);
    expect((await journal('ORDRE_REFUSE')).length).toBe(1);
    await proprietaire.query("UPDATE delestage_ordre SET rang = 100 WHERE service = 'socle'");
    await proprietaire.query("UPDATE delestage_ordre SET rang = 1 WHERE service = 'transcodage'");
    await proprietaire.query("UPDATE delestage_ordre SET rang = 9 WHERE service = 'socle'");
    await simuler(100);
  }, 60_000);

  it('INF-10 : journal d’audit en ajout seul (ni modification, ni suppression, même pour le propriétaire)', async () => {
    await expect(proprietaire.query("UPDATE delestage_journal SET service = 'x'")).rejects.toThrow(
      /suppression logique/,
    );
    await expect(proprietaire.query('DELETE FROM delestage_journal')).rejects.toThrow(/suppression logique/);
    await expect(proprietaire.query('TRUNCATE delestage_journal')).rejects.toThrow(/suppression logique/);
    await expect(proprietaire.query('DELETE FROM delestage_arrets')).rejects.toThrow(/suppression logique/);
    await expect(pool.query('DELETE FROM delestage_journal')).rejects.toThrow();
    expect((await journal()).length).toBeGreaterThan(10);
  });
});

describe('réduction du transcodage réel (file bornée)', () => {
  it('INF-10 : file suspendue — plus aucune tâche ne démarre, aucune n’est perdue ; reprise : toutes s’exécutent', async () => {
    const lancees: string[] = [];
    const f = new FileTranscodage<string>(async (t) => {
      lancees.push(t);
      await pause(10);
      return t;
    }, 2);
    f.suspendre();
    const vers = ['a', 'b', 'c'].map((t) => f.soumettre(t));
    await pause(100);
    expect(lancees).toEqual([]);
    expect(f.enAttente).toBe(3);
    f.reprendre();
    expect(await Promise.all(vers)).toEqual(['a', 'b', 'c']);
    expect(lancees).toEqual(['a', 'b', 'c']);
    expect(f.maximumObserve).toBeLessThanOrEqual(2);
  });
});
