/**
 * T2-13 — APP-07 : les exemples de modeles/services/exemples/ sont EXÉCUTÉS contre des services réels du banc
 * (PostgreSQL et Valkey des globalSetup, Garage réel et Mailpit en docker local, images par les miroirs), et leurs
 * variables d'environnement sont comparées au contrat du TDR §10.4 (noms stables). Aucun exemple ne passe plus
 * seulement `node --check`.
 *
 * NON VÉRIFIÉ (écrit aussi dans modeles/services/README.md) :
 *  - « courriel » : exécuté contre Mailpit (vrai serveur SMTP, message reçu et relu), PAS contre le relais interne de la
 *    plateforme (Stalwart, ADR-48), non livré par ce ticket ;
 *  - « transcodage » : l'API de transcodage n'est pas livrée ; l'exemple est exécuté contre un double HTTP qui ne vérifie
 *    que la forme de la requête (méthode, chemin, jeton, corps), jamais un transcodage réel (FFmpeg réel : services.test.ts) ;
 *  - « bd » : l'exemple n'ouvre pas de connexion (le pilote relève de l'application) ; l'URL qu'il lit est éprouvée contre
 *    le PostgreSQL réel par un client pg.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PROFILS_TRANSCODAGE } from '../../apps/api/src/domaine/file-transcodage.js';
import { SERVICES_APPLICATION, type ServiceApplication } from '../../apps/api/src/domaine/services-application.js';
import { docker } from '../securite/passerelles-banc-outils.js';
import { demarrerGarage, REGION_GARAGE, type GarageLocal } from './outils-garage.js';

const R = new URL('../../', import.meta.url).pathname;
const sfx = randomBytes(3).toString('hex');
const exemple = (id: ServiceApplication['id']): string => join(R, `modeles/services/exemples/${id}.mjs`);

/** Variables lues par l'exemple mais qui ne font pas partie du contrat du §10.4 (réglages facultatifs de l'exemple). */
const FACULTATIVES = new Set(['CACHE_PREFIXE', 'S3_REGION', 'PORT', 'EXEMPLE_UNIQUE']);

const lancer = (
  id: ServiceApplication['id'],
  env: Record<string, string>,
): Promise<{ status: number | null; stdout: string; stderr: string }> =>
  new Promise((ok) => {
    // Environnement MINIMAL : aucune variable du service ne vient du processus de test, seulement celles qu'on pose.
    const p = spawn(process.execPath, [exemple(id)], {
      env: { PATH: process.env['PATH'] ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    p.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    p.on('close', (status) => {
      ok({ status, stdout, stderr });
    });
  });
const sortieJson = async (p: ReturnType<typeof lancer>): Promise<Record<string, unknown>> => {
  const r = await p;
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Record<string, unknown>;
};

describe('T2-13 — APP-07 : variables des exemples = contrat du TDR §10.4', () => {
  const tdr = readFileSync(join(R, 'docs/tdr/SouverainNet_TDR_v2.1.md'), 'utf8');
  const section = /### 10\.4 Services offerts aux applications([\s\S]*?)### 10\.5/.exec(tdr)?.[1] ?? '';
  const lignes = section
    .split('\n')
    .filter((l) => l.startsWith('| ') && !l.startsWith('| Service') && !l.includes('---'));
  const idDe: Record<string, ServiceApplication['id']> = {
    BD: 'bd',
    Objets: 'objets',
    Cache: 'cache',
    File: 'file',
    'Temps réel': 'temps-reel',
    Transcodage: 'transcodage',
    Courriel: 'courriel',
  };

  it('APP-07 : le tableau du §10.4 du TDR est lu (sept services) et le catalogue en reprend EXACTEMENT les variables', () => {
    expect(lignes).toHaveLength(7);
    for (const l of lignes) {
      const [, nom, vars] = l.split('|').map((x) => x.trim());
      const id = idDe[nom ?? ''];
      expect(id, `service inconnu : ${nom ?? ''}`).toBeDefined();
      const noms = [...(vars ?? '').matchAll(/`([A-Z0-9_]+)`/g)].map((m) => m[1] ?? '');
      const service = SERVICES_APPLICATION.find((s) => s.id === id);
      expect([...(service?.variables ?? [])].sort(), String(id)).toEqual(noms.sort());
    }
  });

  it.each(SERVICES_APPLICATION.filter((s) => s.id !== 'temps-reel'))(
    'APP-07 : l’exemple « $id » lit exactement les variables du contrat ($variables), et aucune autre',
    (s) => {
      const source = readFileSync(join(R, s.exemple), 'utf8');
      const lues = new Set<string>();
      for (const m of source.matchAll(/process\.env\.([A-Z0-9_]+)/g)) lues.add(m[1] ?? '');
      for (const m of source.matchAll(/const\s*\{([^}]*)\}\s*=\s*process\.env/g))
        for (const n of (m[1] ?? '').split(',')) if (n.trim() !== '') lues.add(n.trim());
      const hors = [...lues].filter((n) => !FACULTATIVES.has(n));
      expect(hors.sort()).toEqual([...s.variables].sort());
    },
  );

  it('APP-07 : l’exemple « temps-reel » ne lit aucune variable de service (le contrat n’en a pas)', () => {
    const source = readFileSync(exemple('temps-reel'), 'utf8');
    const lues = [...source.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((m) => m[1] ?? '');
    expect(lues.filter((n) => !FACULTATIVES.has(n))).toEqual([]);
  });
});

describe('T2-13 — APP-07 : « bd » sur le PostgreSQL réel du banc', () => {
  it('APP-07 : l’exemple décrit l’URL réelle ; un client pg ouvre cette même base ; sans DATABASE_URL, l’exemple échoue', async () => {
    const url = inject('pgUrl');
    const s = await sortieJson(lancer('bd', { DATABASE_URL: `${url}?sslmode=disable` }));
    expect(s).toMatchObject({ protocole: 'postgres:', hote: '127.0.0.1', base: 'postgres', sslmode: 'disable' });
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      const r = await c.query<{ d: string }>('SELECT current_database() AS d');
      expect(r.rows[0]?.d).toBe(s['base']);
    } finally {
      await c.end();
    }
    // La variable lue est bien DATABASE_URL : une autre variable ne la remplace pas (mutation E1).
    expect((await lancer('bd', { XX_URL: url })).status).not.toBe(0);
    expect((await lancer('bd', {})).status).not.toBe(0);
  });
});

describe('T2-13 — APP-07 : « cache » et « file » sur le Valkey réel du banc', () => {
  it('APP-07 : « cache » (CACHE_URL) rend SET puis GET ; sans CACHE_URL (QUEUE_URL seule), il échoue', async () => {
    const url = inject('valkeyUrl');
    const prefixe = `t:app07:${sfx}:`;
    const s = await sortieJson(lancer('cache', { CACHE_URL: url, CACHE_PREFIXE: prefixe }));
    expect(s['reponses']).toEqual(expect.arrayContaining(['+OK', 'bonjour']));
    expect((await lancer('cache', { QUEUE_URL: url, CACHE_PREFIXE: prefixe })).status).not.toBe(0);
  });

  it('APP-07 : « file » (QUEUE_URL) empile puis dépile la tâche ; sans QUEUE_URL (CACHE_URL seule), il échoue', async () => {
    const url = inject('valkeyUrl');
    const prefixe = `t:app07:${sfx}:`;
    const s = await sortieJson(lancer('file', { QUEUE_URL: url, CACHE_PREFIXE: prefixe }));
    // LPUSH rend la longueur (1), RPOP rend la tâche empilée.
    expect(s['reponses']).toEqual(expect.arrayContaining([':1', 'tache-1']));
    expect((await lancer('file', { CACHE_URL: url, CACHE_PREFIXE: prefixe })).status).not.toBe(0);
  });
});

describe('T2-13 — APP-07 : « objets » sur Garage réel (docker local)', () => {
  let garage: GarageLocal;
  let acces: { bucket: string; accessKey: string; secretKey: string };
  beforeAll(async () => {
    garage = await demarrerGarage('c4');
    acces = garage.creer(`app07-${sfx}`);
    // La clé et le compartiment sont pris en compte après un court délai : on attend un dépôt accepté.
    const env = envObjets();
    for (let i = 0; i < 40; i++) {
      if ((await lancer('objets', env)).stdout.includes('"depot":200')) break;
      await new Promise((ok) => setTimeout(ok, 500));
    }
  }, 240_000);
  afterAll(() => {
    garage.arreter();
  });
  const envObjets = (): Record<string, string> => ({
    S3_ENDPOINT: garage.endpoint,
    S3_BUCKET: acces.bucket,
    S3_ACCESS_KEY: acces.accessKey,
    S3_SECRET_KEY: acces.secretKey,
    S3_REGION: REGION_GARAGE,
  });

  it('APP-07 : l’exemple dépose puis relit un objet (200, « bonjour »), signature v4 acceptée par Garage', async () => {
    expect(await sortieJson(lancer('objets', envObjets()))).toEqual({ depot: 200, relu: 'bonjour' });
  });

  it('APP-07 : une clé secrète fausse est refusée par Garage (l’exemple signe réellement), un compartiment inconnu aussi', async () => {
    const faux = await sortieJson(lancer('objets', { ...envObjets(), S3_SECRET_KEY: 'x'.repeat(64) }));
    expect(faux['depot']).toBe(403);
    expect(faux['relu']).not.toBe('bonjour');
    const autre = await sortieJson(lancer('objets', { ...envObjets(), S3_BUCKET: 'c-inexistant' }));
    expect(autre['depot']).not.toBe(200);
  });

  it('APP-07 : sans S3_ENDPOINT, l’exemple échoue', async () => {
    const sans = Object.fromEntries(Object.entries(envObjets()).filter(([n]) => n !== 'S3_ENDPOINT'));
    expect((await lancer('objets', sans)).status).not.toBe(0);
  });
});

describe('T2-13 — APP-07 : « courriel » sur un vrai serveur SMTP (Mailpit, docker local) — PAS le relais Stalwart', () => {
  const NOM = `c4-mailpit-${sfx}`;
  let smtp = 0;
  let api = 0;
  beforeAll(async () => {
    const r = docker([
      'run',
      '-d',
      '--name',
      NOM,
      '-p',
      '127.0.0.1::1025',
      '-p',
      '127.0.0.1::8025',
      'mirror.gcr.io/axllent/mailpit:v1.21',
    ]);
    if (r.status !== 0) throw new Error(`mailpit : ${r.sortie.slice(-300)}`);
    const port = (p: string): number => Number(/:(\d+)\s*$/m.exec(docker(['port', NOM, p]).sortie)?.[1] ?? 0);
    smtp = port('1025/tcp');
    api = port('8025/tcp');
    for (let i = 0; i < 60; i++) {
      if (
        await fetch(`http://127.0.0.1:${String(api)}/api/v1/info`).then(
          (x) => x.ok,
          () => false,
        )
      )
        return;
      await new Promise((ok) => setTimeout(ok, 500));
    }
    throw new Error('mailpit non prêt');
  }, 120_000);
  afterAll(() => {
    docker(['rm', '-f', NOM]);
  });

  it('APP-07 : l’exemple remet un message que le serveur a REÇU (objet, destinataire), via SMTP_URL', async () => {
    const s = await sortieJson(lancer('courriel', { SMTP_URL: `smtp://127.0.0.1:${String(smtp)}` }));
    expect(s).toEqual({ termine: true });
    let messages: { Subject: string; To: { Address: string }[]; From: { Address: string } }[] = [];
    for (let i = 0; i < 20 && messages.length === 0; i++) {
      const rep = (await (await fetch(`http://127.0.0.1:${String(api)}/api/v1/messages`)).json()) as {
        messages: typeof messages;
      };
      messages = rep.messages;
      if (messages.length === 0) await new Promise((ok) => setTimeout(ok, 250));
    }
    expect(messages).toHaveLength(1);
    expect(messages[0]?.Subject).toBe('Exemple');
    expect(messages[0]?.To[0]?.Address).toBe('admin@exemple.invalid');
    expect(messages[0]?.From.Address).toBe('app@exemple.invalid');
  });

  it('APP-07 : sans SMTP_URL, l’exemple échoue', async () => {
    expect((await lancer('courriel', {})).status).not.toBe(0);
  });
});

describe('T2-13 — APP-07 : « transcodage » face à un DOUBLE HTTP (API non livrée : non vérifié sur l’API réelle)', () => {
  let serveur: Server;
  let base = '';
  const recus: { methode: string; url: string; autorisation: string; corps: string }[] = [];
  beforeAll(async () => {
    serveur = createServer((req, res) => {
      const morceaux: Buffer[] = [];
      req.on('data', (c: Buffer) => morceaux.push(c));
      req.on('end', () => {
        recus.push({
          methode: req.method ?? '',
          url: req.url ?? '',
          autorisation: req.headers.authorization ?? '',
          corps: Buffer.concat(morceaux).toString(),
        });
        res.statusCode = 202;
        res.end('{}');
      });
    });
    await new Promise<void>((ok) => serveur.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${String((serveur.address() as AddressInfo).port)}`;
  });
  afterAll(() => {
    serveur.close();
  });

  it('APP-07 : l’exemple POST /taches sur MEDIA_API_URL avec le jeton MEDIA_TOKEN et un profil qui existe', async () => {
    const s = await sortieJson(lancer('transcodage', { MEDIA_API_URL: base, MEDIA_TOKEN: 'jeton-essai' }));
    expect(s).toEqual({ statut: 202 });
    expect(recus).toHaveLength(1);
    expect(recus[0]).toMatchObject({ methode: 'POST', url: '/taches', autorisation: 'Bearer jeton-essai' });
    const corps = JSON.parse(recus[0]?.corps ?? '{}') as { entree: string; profil: string };
    expect(corps.entree).toBeTruthy();
    expect(Object.keys(PROFILS_TRANSCODAGE)).toContain(corps.profil);
  });

  it('APP-07 : sans MEDIA_API_URL, rien n’est envoyé (échec de l’exemple)', async () => {
    const avant = recus.length;
    expect((await lancer('transcodage', { MEDIA_TOKEN: 'jeton-essai' })).status).not.toBe(0);
    expect(recus.length).toBe(avant);
  });
});
