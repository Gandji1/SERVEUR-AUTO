/**
 * T2-13 — APP-07 : services offerts aux applications (§10.4) : quotas, documentation, exemple exécutable ; transcodage
 * par une file à concurrence bornée (FFmpeg réel, priorité basse).
 * Les exemples « bd », « objets », « file », « courriel » et « transcodage » sont exécutés par services-reels.test.ts
 * (services réels du banc ; voir modeles/services/README.md pour ce qui reste NON VÉRIFIÉ : relais de courriel
 * interne et API de transcodage, non livrés).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, inject, it } from 'vitest';
import {
  argumentsFfmpeg,
  CONCURRENCE_TRANSCODAGE,
  FileTranscodage,
  PROFILS_TRANSCODAGE,
} from '../../apps/api/src/domaine/file-transcodage.js';
import { SERVICES_APPLICATION } from '../../apps/api/src/domaine/services-application.js';
import schema from '../../contracts/souverain.schema.json' with { type: 'json' };

const R = new URL('../../', import.meta.url).pathname;
const temporaires: string[] = [];
afterAll(() => {
  for (const d of temporaires) rmSync(d, { recursive: true, force: true });
});
const dormir = (ms: number): Promise<void> =>
  new Promise((ok) => {
    setTimeout(ok, ms);
  });

describe('T2-13 — APP-07 : catalogue des services (quotas, documentation, exemple)', () => {
  it('APP-07 : les sept services du §10.4 sont décrits, avec leurs variables d’environnement exactes', () => {
    const attendu: Record<string, string[]> = {
      bd: ['DATABASE_URL'],
      objets: ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'],
      cache: ['CACHE_URL'],
      file: ['QUEUE_URL'],
      'temps-reel': [],
      transcodage: ['MEDIA_API_URL', 'MEDIA_TOKEN'],
      courriel: ['SMTP_URL'],
    };
    expect(Object.fromEntries(SERVICES_APPLICATION.map((s) => [s.id, [...s.variables]]))).toEqual(attendu);
  });

  it('APP-07 : chaque service a un quota (champ du manifeste ou limite de la plateforme), une documentation et un exemple qui existent', () => {
    const services = schema.properties.spec.properties.services.properties as Record<string, unknown>;
    for (const s of SERVICES_APPLICATION) {
      expect(s.quotaManifeste !== undefined || s.quotaPlateforme !== undefined, `${s.id} : quota`).toBe(true);
      if (s.quotaManifeste !== undefined) {
        // « services.database.quota » : le champ existe dans le schéma du manifeste.
        const [, service, champ] = s.quotaManifeste.split('.');
        const def = services[service === 'database' ? 'database' : service === 'objects' ? 'objects' : 'cache'] as {
          properties: Record<string, unknown>;
        };
        expect(Object.keys(def.properties), s.id).toContain(champ);
      }
      expect(existsSync(join(R, s.documentation)), s.documentation).toBe(true);
      expect(existsSync(join(R, s.exemple)), s.exemple).toBe(true);
      const doc = readFileSync(join(R, s.documentation), 'utf8');
      for (const v of s.variables) expect(doc, `${s.id} : ${v}`).toContain(v);
      expect(doc, `${s.id} : quota documenté`).toMatch(/Quota\s*:/);
      expect(doc, `${s.id} : exemple cité`).toContain(`exemples/${s.id}.mjs`);
    }
    // Aucun fichier d'exemple orphelin.
    expect(readdirSync(join(R, 'modeles/services/exemples')).sort()).toEqual(
      SERVICES_APPLICATION.map((s) => `${s.id}.mjs`).sort(),
    );
  });

  it('APP-07 : chaque exemple est du JavaScript valide (node --check)', () => {
    for (const s of SERVICES_APPLICATION) {
      const r = spawnSync(process.execPath, ['--check', join(R, s.exemple)], { encoding: 'utf8' });
      expect(r.status, `${s.exemple} : ${r.stderr}`).toBe(0);
    }
  });

  it('APP-07 : l’exemple « cache » s’exécute contre un Valkey réel et rend SET puis GET', () => {
    const url = new URL(inject('valkeyUrl'));
    const r = spawnSync(process.execPath, [join(R, 'modeles/services/exemples/cache.mjs')], {
      encoding: 'utf8',
      env: { ...process.env, CACHE_URL: url.toString(), CACHE_PREFIXE: `t:essai:app:${String(process.pid)}:` },
    });
    expect(r.status, r.stderr).toBe(0);
    const { reponses } = JSON.parse(r.stdout) as { reponses: string[] };
    expect(reponses).toContain('+OK');
    expect(reponses).toContain('bonjour');
  });

  it('APP-07 : l’exemple « temps-reel » accepte une mise à niveau WebSocket (101) sur son port', async () => {
    const port = 38_000 + (process.pid % 1000);
    const enfant = spawn(process.execPath, [join(R, 'modeles/services/exemples/temps-reel.mjs')], {
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await new Promise<void>((ok) =>
        enfant.stdout.once('data', () => {
          ok();
        }),
      );
      const { connect } = await import('node:net');
      const reponse = await new Promise<string>((ok) => {
        const s = connect({ host: '127.0.0.1', port }, () => {
          s.write(
            `GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        let t = '';
        s.on('data', (d) => (t += d.toString()));
        s.on('close', () => {
          ok(t);
        });
      });
      expect(reponse).toContain('101 Switching Protocols');
      expect(reponse).toContain('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
    } finally {
      enfant.kill();
    }
  });
});

describe('T2-13 — APP-07 : file de transcodage à concurrence bornée', () => {
  it('APP-07 : jamais plus de `concurrence` tâches en même temps, ordre d’arrivée respecté, toutes terminées', async () => {
    let actives = 0;
    let pic = 0;
    const ordre: string[] = [];
    const f = new FileTranscodage<string>(async (t) => {
      actives++;
      pic = Math.max(pic, actives);
      ordre.push(t);
      await dormir(15);
      actives--;
      return t;
    }, 2);
    const noms = Array.from({ length: 12 }, (_, i) => `t${String(i)}`);
    const r = await Promise.all(noms.map((n) => f.soumettre(n)));
    expect(r).toEqual(noms);
    expect(pic).toBe(2);
    expect(f.maximumObserve).toBe(2);
    expect(ordre).toEqual(noms);
    expect(f.enCours).toBe(0);
    expect(f.enAttente).toBe(0);
    expect(CONCURRENCE_TRANSCODAGE).toBeGreaterThanOrEqual(1);
  });

  it('APP-07 : la file pleine refuse, une tâche en échec libère sa place, une concurrence invalide est refusée', async () => {
    let liberer: () => void = () => undefined;
    const bloc = new Promise<void>((ok) => {
      liberer = ok;
    });
    const f = new FileTranscodage<void>(
      (t) => (t === 'echec' ? Promise.reject(new Error('ffmpeg a échoué')) : bloc),
      1,
      2,
    );
    const p1 = f.soumettre('a');
    const p2 = f.soumettre('b');
    const p3 = f.soumettre('c');
    await expect(f.soumettre('d')).rejects.toThrow('file de transcodage pleine');
    liberer();
    await Promise.all([p1, p2, p3]);
    await expect(f.soumettre('echec')).rejects.toThrow('ffmpeg a échoué');
    await expect(f.soumettre('e')).resolves.toBeUndefined();
    expect(f.enCours).toBe(0);
    expect(() => new FileTranscodage(() => Promise.resolve(), 0)).toThrow(RangeError);
  });

  it('APP-07 : FFmpeg réel — quatre transcodages 240p sous une file de 2, priorité basse (nice 19), segments HLS produits', async () => {
    const dossier = mkdtempSync(join(tmpdir(), 'c1-transcodage-'));
    temporaires.push(dossier);
    const source = join(dossier, 'source.mp4');
    execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=6:size=640x360:rate=15',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=6',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      '-shortest',
      source,
    ]);
    const intervalles: { debut: number; fin: number }[] = [];
    const nices: number[] = [];
    const f = new FileTranscodage<string>(async (n) => {
      const sortie = join(dossier, n);
      execFileSync('mkdir', ['-p', sortie]);
      const debut = Date.now();
      await new Promise<void>((ok, ko) => {
        const p = spawn('nice', ['-n', '19', 'ffmpeg', ...argumentsFfmpeg('240p', source, sortie)], {
          stdio: 'ignore',
        });
        // Priorité effective du processus ffmpeg (champ « nice » de /proc/<pid>/stat), relevée pendant l'exécution.
        const relever = setInterval(() => {
          const pid = spawnSync('pgrep', ['-n', '-f', `hls_segment_filename ${sortie}/`], {
            encoding: 'utf8',
          }).stdout.trim();
          if (pid !== '' && existsSync(`/proc/${pid}/stat`)) {
            const champs = readFileSync(`/proc/${pid}/stat`, 'utf8')
              .replace(/^.*\) /, '')
              .split(' ');
            nices.push(Number(champs[16]));
          }
        }, 100);
        p.on('exit', (c) => {
          clearInterval(relever);
          if (c === 0) ok();
          else ko(new Error(`ffmpeg : code ${String(c)}`));
        });
      });
      intervalles.push({ debut, fin: Date.now() });
      return n;
    }, 2);
    await Promise.all(['v1', 'v2', 'v3', 'v4'].map((n) => f.soumettre(n)));
    expect(f.maximumObserve).toBe(2);
    // Recoupement mesuré : à aucun instant plus de 2 transcodages ne se chevauchent.
    for (const x of intervalles) {
      const t = (x.debut + x.fin) / 2;
      expect(intervalles.filter((y) => y.debut <= t && t <= y.fin).length).toBeLessThanOrEqual(2);
    }
    for (const n of ['v1', 'v2', 'v3', 'v4']) {
      const fichiers = readdirSync(join(dossier, n));
      expect(fichiers).toContain('index.m3u8');
      expect(fichiers.some((x) => x.endsWith('.ts'))).toBe(true);
    }
    expect(nices.length, 'priorité relevée').toBeGreaterThan(0);
    expect(nices.every((v) => v === 19)).toBe(true);
    // Hauteur de sortie : 240 lignes.
    const dim = execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=height',
        '-of',
        'csv=p=0',
        join(dossier, 'v1/index.m3u8'),
      ],
      { encoding: 'utf8' },
    ).trim();
    expect(Number(dim.split('\n')[0])).toBe(PROFILS_TRANSCODAGE['240p'].hauteur);
  }, 180_000);

  it('APP-07 : les arguments FFmpeg refusent un chemin à métacaractères', () => {
    expect(() => argumentsFfmpeg('240p', '/tmp/a;rm -rf', '/tmp/s')).toThrow(RangeError);
    expect(argumentsFfmpeg('1080p', '/tmp/a.mp4', '/tmp/s')).toContain('scale=-2:1080');
  });
});
