/**
 * T3-07 — trous de test relevés par la vérification indépendante : INF-10 (une réponse Prometheus « success » SANS série n'est pas
 * 0 % de batterie), INF-10 (hystérésis en intégration : une batterie qui oscille autour d'un seuil ne provoque ni arrêt ni
 * redémarrage en rafale), AUT-06 (à la reprise, un service n'est jamais démarré avant ce dont il dépend).
 * Banc : PostgreSQL RÉEL (ordre, configuration, arrêts, journal), Prometheus RÉEL (image figée du banc de supervision), conteneurs
 * RÉELS pour les services (ordre de démarrage lu dans les horodatages de Docker, hors du moteur). LA CHARGE DE LA BATTERIE EST
 * SIMULÉE (capteur d'essai, infra/supervision/banc/capteur.sh) : ces essais prouvent le chemin et la décision, PAS la mesure d'un
 * onduleur ni la tenue d'une batterie : matériel, NON VÉRIFIÉ (ENG-07).
 * Mutations jouées (puis restaurées) : M16 = absence de série lue comme 0 % (delestage-prometheus.ts) ; hystérésis ignorée
 * (niveauCible) ; M13 = ordre de reprise non inversé et dépendances ignorées (ordreReprise, peutRedemarrer) ; reprise qui continue
 * après l'échec du démarrage d'une dépendance.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tourDelestage, type PortesDelestage } from '../../apps/api/src/domaine/delestage-moteur.js';
import type { ServiceDelestage } from '../../apps/api/src/domaine/delestage.js';
import { lireChargePrometheus } from '../../apps/api/src/infra/delestage-prometheus.js';
import { baseDeTest } from './base.js';

const R = new URL('../../', import.meta.url).pathname;
const P = 'h19-del';
const banc = readFileSync(join(R, 'infra/supervision/banc/banc.sh'), 'utf8');
const image = (nom: string): string => new RegExp(`^${nom}=(\\S+)`, 'm').exec(banc)?.[1] ?? '';
const PROM = image('PROM');
const BUSYBOX = image('BUSYBOX');
const docker = (...a: string[]): string => execFileSync('docker', a, { encoding: 'utf8', stdio: 'pipe' }).trim();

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
const ORDRE_REPRISE = [...ORDRE_ARRET].reverse();
const PRIORITAIRES = SERVICES.filter((s) => s.prioritaire).map((s) => s.service);
const NON_PRIORITAIRES = SERVICES.filter((s) => !s.prioritaire).map((s) => s.service);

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
      /* Prometheus pas encore prêt, ou pas de série */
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
/** Réponse brute de Prometheus à la requête de lecture de la charge. */
async function reponseBrute(): Promise<{ status: string; data: { result: unknown[] } }> {
  const r = await fetch(`${urlProm}/api/v1/query?query=${encodeURIComponent('min(batterie_charge_pourcent)')}`);
  return (await r.json()) as { status: string; data: { result: unknown[] } };
}
function etat(s: string): { enCours: boolean; demarre: number } {
  const [run, deb] = docker('inspect', '-f', '{{.State.Running}}|{{.State.StartedAt}}', conteneur(s)).split('|');
  return { enCours: run === 'true', demarre: Date.parse(deb ?? '') };
}
const enCours = (): string[] => NOMS.filter((s) => etat(s).enCours).sort();
interface Appel {
  type: 'arreter' | 'demarrer';
  service: string;
}
const appels: Appel[] = [];
function portes(echecDemarrage: ReadonlySet<string> = new Set()): PortesDelestage {
  return {
    lireCharge: lire,
    pause,
    actions: {
      arreter: (s) => {
        appels.push({ type: 'arreter', service: s.service });
        docker('stop', '-t', '2', conteneur(s.service));
        return Promise.resolve();
      },
      demarrer: (s) => {
        appels.push({ type: 'demarrer', service: s.service });
        if (echecDemarrage.has(s.service)) return Promise.reject(new Error('démarrage refusé (essai)'));
        docker('start', conteneur(s.service));
        return Promise.resolve();
      },
    },
  };
}
const journal = async (
  evenement: string,
): Promise<{ service: string | null; charge: string | null; detail: { erreur?: string } }[]> =>
  (
    await pool.query<{ service: string | null; charge: string | null; detail: { erreur?: string } }>(
      `SELECT service, charge_pourcent::text AS charge, detail FROM delestage_journal WHERE evenement = $1 ORDER BY horodatage, id`,
      [evenement],
    )
  ).rows;
const arretesOuverts = async (): Promise<string[]> =>
  (await pool.query<{ service: string }>('SELECT service FROM delestage_arrets WHERE retabli_le IS NULL')).rows
    .map((r) => r.service)
    .sort();
/** Un tour à la charge donnée ; renvoie le bilan et les gestes posés pendant ce tour. */
async function tourA(
  charge: number,
  p: PortesDelestage = portes(),
): Promise<{ bilan: Awaited<ReturnType<typeof tourDelestage>>; gestes: Appel[] }> {
  await simuler(charge);
  appels.length = 0;
  const bilan = await tourDelestage(pool, p);
  return { bilan, gestes: [...appels] };
}

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
  await proprietaire.query(
    `INSERT INTO delestage_configuration (seuil_reduction_pourcent, seuil_arret_pourcent, hysteresis_pourcent, delai_demarrage_secondes)
     VALUES (40, 20, 5, 1)`,
  );
  for (const s of SERVICES)
    await proprietaire.query(
      'INSERT INTO delestage_ordre (service, categorie, classe, prioritaire, rang, noeud, depend_de) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [s.service, s.categorie, s.classe, s.prioritaire, s.rang, s.noeud, s.dependDe],
    );
  dossier = mkdtempSync(join(tmpdir(), 'h19-delestage-'));
  writeFileSync(
    join(dossier, 'prometheus.yml'),
    `global: { scrape_interval: 1s, scrape_timeout: 1s, evaluation_interval: 1s }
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

describe('INF-10 — une réponse Prometheus « success » sans série n’est PAS 0 % de batterie (mutation M16 : lecture 0 % → arrêt ordonné à tort)', () => {
  it('INF-10 : capteur muet (réponse success, aucune série) → la lecture est refusée, le moteur n’agit pas, tous les services tournent, le journal l’écrit', async () => {
    docker('exec', `${P}-capteurs`, 'sh', '-c', ': > /www/metrics');
    // La réponse réelle de Prometheus : « success » avec un résultat VIDE (la série devient obsolète à la collecte suivante).
    await attendre('Prometheus ne voit plus aucune série', async () => (await reponseBrute()).data.result.length === 0);
    const brute = await reponseBrute();
    expect(brute.status).toBe('success');
    expect(brute.data.result).toEqual([]);
    await expect(lire()).rejects.toThrow(/absente ou hors 0-100/);
    appels.length = 0;
    const b = await tourDelestage(pool, portes());
    expect(b.charge).toBeNull();
    expect(b.arretes).toEqual([]);
    expect(b.repris).toEqual([]);
    expect(appels).toEqual([]); // aucun geste
    expect(enCours()).toEqual([...NOMS].sort());
    expect(await arretesOuverts()).toEqual([]);
    expect((await journal('ARRET')).length).toBe(0);
    const illisibles = await journal('CHARGE_ILLISIBLE');
    expect(illisibles.length).toBe(1);
    expect(illisibles[0]?.charge).toBeNull();
    expect(illisibles[0]?.detail.erreur).toMatch(/absente ou hors 0-100/);
    await simuler(100);
  }, 90_000);

  it('INF-10 : contrepartie — une vraie lecture de 0 % est lue 0 % et déclenche l’arrêt ordonné (l’absence de série n’est donc pas confondue avec elle)', async () => {
    const { bilan } = await tourA(0);
    expect(bilan.charge).toBe(0);
    expect(bilan.arretes).toEqual(ORDRE_ARRET);
    expect(enCours()).toEqual([]);
    const { bilan: repris } = await tourA(100);
    expect(repris.repris).toEqual(ORDRE_REPRISE);
    expect(enCours()).toEqual([...NOMS].sort());
    expect(await arretesOuverts()).toEqual([]);
  }, 120_000);
});

describe('INF-10 — hystérésis en intégration : une batterie qui oscille autour d’un seuil (40 %, 20 %, marge 5) ne provoque pas d’arrêt ni de redémarrage en rafale', () => {
  it('INF-10 : arrêt ordonné sous 20 % ; autour de 20–25 % rien ne redémarre ; à 26 % seuls les prioritaires reprennent ; autour de 40–45 % rien de plus ; à 46 % le reste reprend', async () => {
    const arret = await tourA(15);
    expect(arret.bilan.niveau).toBe(2);
    expect(arret.gestes.filter((g) => g.type === 'arreter')).toHaveLength(NOMS.length);
    expect(enCours()).toEqual([]);

    // Oscillation sous 25 % (arrêt 20 + marge 5) : le niveau 2 est tenu, aucun démarrage.
    for (const v of [21, 19, 24.9, 20.5, 24]) {
      const t = await tourA(v);
      expect(t.gestes, `charge ${String(v)}`).toEqual([]);
      expect(t.bilan.repris, `charge ${String(v)}`).toEqual([]);
      expect(t.bilan.niveau).toBe(2);
    }
    expect(enCours()).toEqual([]);

    // 26 % : au-dessus de la marge, sous le seuil de réduction : niveau 1, les prioritaires reprennent.
    const repriseP = await tourA(26);
    expect(repriseP.bilan.niveau).toBe(1);
    expect(repriseP.bilan.repris).toEqual(ORDRE_REPRISE.filter((s) => PRIORITAIRES.includes(s)));
    expect(enCours()).toEqual([...PRIORITAIRES].sort());

    // Oscillation autour de 25 % APRÈS la reprise des prioritaires : on ne ré-arrête rien tant que la charge reste au-dessus de 20 %
    // (l'hystérésis ne s'applique qu'à la sortie du niveau 2 ; y rentrer exige de repasser SOUS le seuil d'arrêt).
    for (const v of [24, 26, 23, 25.5, 24.9]) {
      const t = await tourA(v);
      expect(t.gestes, `charge ${String(v)} : arrêt/redémarrage en rafale`).toEqual([]);
      expect(t.bilan.niveau).toBe(1);
    }
    expect(enCours()).toEqual([...PRIORITAIRES].sort());

    // Oscillation autour de 40 % depuis le niveau 1 : aucune charge non prioritaire ne repart avant 45 %, rien n'est arrêté non plus.
    for (const v of [41, 39, 44.9, 39.5, 43]) {
      const t = await tourA(v);
      expect(t.gestes, `charge ${String(v)}`).toEqual([]);
      expect(t.bilan.niveau).toBe(1);
    }
    expect(enCours()).toEqual([...PRIORITAIRES].sort());

    // 46 % : au-dessus de 40 + 5 : niveau 0, le reste reprend.
    const repriseN = await tourA(46);
    expect(repriseN.bilan.niveau).toBe(0);
    expect(repriseN.bilan.repris).toEqual(ORDRE_REPRISE.filter((s) => NON_PRIORITAIRES.includes(s)));
    expect(enCours()).toEqual([...NOMS].sort());
    expect(await arretesOuverts()).toEqual([]);
  }, 300_000);

  it('INF-10 : depuis le fonctionnement normal, descendre sous 40 % réduit une fois le transcodage ; osciller entre 38 et 44,9 % ne l’arrête ni ne le relance (un seul geste en tout)', async () => {
    const premier = await tourA(39);
    expect(premier.gestes).toEqual([{ type: 'arreter', service: 'transcodage' }]);
    expect(premier.bilan.niveau).toBe(1);
    const tous: Appel[] = [];
    for (const v of [41, 38, 44, 39.9, 44.9, 40]) {
      const t = await tourA(v);
      tous.push(...t.gestes);
      expect(t.bilan.niveau, `charge ${String(v)}`).toBe(1);
    }
    expect(tous).toEqual([]); // ni arrêt ni démarrage : pas de rafale
    expect(enCours()).toEqual(NOMS.filter((s) => s !== 'transcodage').sort());
    expect((await journal('ARRET')).filter((j) => j.service === 'transcodage').length).toBeGreaterThanOrEqual(1);
    const retour = await tourA(100);
    expect(retour.bilan.repris).toEqual(['transcodage']);
    expect(enCours()).toEqual([...NOMS].sort());
  }, 300_000);
});

describe('AUT-06 — à la reprise, un service n’est jamais démarré avant ce dont il dépend (mutation M13 : ordre de reprise non inversé, dépendances ignorées)', () => {
  it('AUT-06 : après arrêt total, la reprise démarre chaque service APRÈS toutes ses dépendances — appels du moteur ET horodatages de démarrage lus dans Docker', async () => {
    await tourA(15);
    expect(enCours()).toEqual([]);
    const t = await tourA(100);
    expect(t.bilan.repris).toEqual(ORDRE_REPRISE);
    expect(t.gestes.map((g) => g.service)).toEqual(ORDRE_REPRISE);
    expect(enCours()).toEqual([...NOMS].sort());
    for (const s of SERVICES)
      for (const d of s.dependDe) {
        expect(
          t.gestes.findIndex((g) => g.service === d),
          `appel : ${d} avant ${s.service}`,
        ).toBeLessThan(t.gestes.findIndex((g) => g.service === s.service));
        // Horodatages de Docker (indépendants du moteur) : démarrages étalés de 1 s, donc strictement ordonnés.
        expect(etat(d).demarre, `Docker : ${d} démarré avant ${s.service}`).toBeLessThan(etat(s.service).demarre);
      }
  }, 180_000);

  it('AUT-06 : si le démarrage d’une dépendance échoue, aucun service qui en dépend n’est démarré ; le tour suivant reprend dans l’ordre', async () => {
    await tourA(15);
    expect(enCours()).toEqual([]);
    const t = await tourA(100, portes(new Set(['base-pg'])));
    expect(t.bilan.repris).toEqual(['socle']);
    expect(t.gestes).toEqual([
      { type: 'demarrer', service: 'socle' },
      { type: 'demarrer', service: 'base-pg' },
    ]);
    expect(enCours()).toEqual(['socle']);
    expect((await journal('REPRISE_ECHEC')).map((j) => j.service)).toEqual(['base-pg']);
    expect(await arretesOuverts()).toEqual(NOMS.filter((s) => s !== 'socle').sort());
    const suite = await tourA(100);
    expect(suite.bilan.repris).toEqual(ORDRE_REPRISE.filter((s) => s !== 'socle'));
    expect(enCours()).toEqual([...NOMS].sort());
    for (const s of SERVICES)
      for (const d of s.dependDe)
        expect(etat(d).demarre, `${d} avant ${s.service}`).toBeLessThan(etat(s.service).demarre);
  }, 180_000);
});
