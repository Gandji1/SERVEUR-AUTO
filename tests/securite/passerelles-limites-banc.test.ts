/**
 * T2-05 / PKI-08 — limites des passerelles sur Caddy + Coraza RÉELS (image construite par infra/passerelle/Dockerfile) :
 * zones de limitation propres à chaque site (noms injectifs), taille de corps alignée sur la borne du site, clé de
 * limitation au /64 pour IPv6, conservation de 720 h du journal sur une archive réellement compressée par Caddy.
 *
 * NON VÉRIFIÉ : clé IPv6 sur `{remote_host}` réel (le démon Docker du banc n'a pas d'IPv6 : le même bloc `map` est exercé
 * dans Caddy sur un en-tête qui porte l'adresse) ; purge exécutée par la boucle horaire de demarrer.sh (le script l'est,
 * avec horloge injectée).
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { genererConfiguration, type RoutePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import { clePrefixe64, lignesCleDebit } from '../../apps/api/src/domaine/passerelles-limites.js';
import { executeurProcessus, SCRIPT_APPLICATION } from '../../apps/api/src/infra/passerelle-porte.js';
import {
  attendre,
  certificatPret,
  construireImage,
  docker,
  lancerPasserelle,
  ouvrirBanc,
  racineInterne,
  requete,
  type Banc,
} from './passerelles-banc-outils.js';

const sfx = randomBytes(4).toString('hex');
const IMAGE = `a5-passerelle:lim-${sfx}`;
const GW = `a5-pass-lim-${sfx}`;
const J = 86_400_000;
let banc: Banc;
let dossier = '';
let ip = '';
let racine = '';

const route = (nom: string, o: Partial<RoutePasserelle> = {}): RoutePasserelle => ({
  nom,
  amont: banc.amont,
  enLigneLe: new Date(Date.now() - 30 * J),
  niveauCrs: 2,
  websocket: false,
  corpsMaxOctets: 1_048_576,
  debitParMinute: 600,
  actif: true,
  ...o,
});
const appliquer = async (routes: RoutePasserelle[]): Promise<void> => {
  const c = genererConfiguration(routes, [], {
    maintenant: new Date(),
    socketAdmin: '/run/passerelle/admin.sock',
    dossierJournal: '/var/log/passerelle',
    dossierDonnees: '/data',
    certificatsInternes: true,
  });
  expect(c.anomalies).toEqual([]);
  const code = await executeurProcessus(
    ['docker', 'exec', '-i', GW, 'sh', '-c', SCRIPT_APPLICATION],
    c.caddyfile,
    120_000,
  );
  expect(code).toBe(0);
  racine = '';
  await attendre(
    () => {
      racine = racineInterne(GW);
      return racine.includes('BEGIN CERTIFICATE');
    },
    60_000,
    'racine interne',
  );
  for (const r of routes) await attendre(() => certificatPret(ip, r.nom, racine), 60_000, `certificat de ${r.nom}`);
};

beforeAll(async () => {
  construireImage(IMAGE);
  banc = await ouvrirBanc(`a5-pass-lim-${sfx}`);
  dossier = mkdtempSync(join(tmpdir(), 'a5-pass-lim-'));
  chmodSync(dossier, 0o755);
  ip = lancerPasserelle(IMAGE, GW, banc, join(dossier, 'gw'), ['a-b.bni', 'a.b.bni', 'gros.bni']);
}, 600_000);
afterAll(() => {
  docker(['rm', '-f', GW]);
  for (const n of ['cle', 'rot']) docker(['rm', '-f', `a5-pass-lim-${n}-${sfx}`]);
  docker(['rmi', '-f', IMAGE]);
  banc.nettoyer();
  if (dossier !== '') rmSync(dossier, { recursive: true, force: true });
}, 120_000);

describe('PKI-08 — zones de limitation et borne de corps', () => {
  it('PKI-08 : a-b.bni et a.b.bni ont chacun leur compteur (5 requêtes par minute chacun) : l’un n’use pas la limite de l’autre', async () => {
    await appliquer([route('a-b.bni', { debitParMinute: 5 }), route('a.b.bni', { debitParMinute: 5 })]);
    const serie = async (nom: string): Promise<number[]> => {
      const r: number[] = [];
      for (let i = 0; i < 8; i++) r.push((await requete(ip, nom, racine)).statut);
      return r;
    };
    expect(await serie('a-b.bni')).toEqual([200, 200, 200, 200, 200, 429, 429, 429]);
    expect(await serie('a.b.bni')).toEqual([200, 200, 200, 200, 200, 429, 429, 429]);
  }, 180_000);

  /** Statuts des requêtes du journal d'accès de la passerelle (JSON de Caddy) pour un nom et une méthode. */
  const statutsJournal = (hote: string, methode: string): number[] => {
    let brut: string;
    try {
      brut = readFileSync(join(dossier, 'gw', 'journal', 'acces.log'), 'utf8');
    } catch {
      return [];
    }
    return brut
      .split('\n')
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l) as { status?: number; request?: { host?: string; method?: string } })
      .filter((e) => e.request?.host === hote && e.request.method === methode)
      .map((e) => e.status ?? 0);
  };
  const refusJournalises = (): number => statutsJournal('gros.bni', 'POST').filter((c) => c === 413).length;

  const multipart = (octets: number): { corps: Buffer; entetes: Record<string, string> } => {
    const f = 'frontiere-essai';
    const tete = Buffer.from(
      `--${f}\r\nContent-Disposition: form-data; name="fichier"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    );
    const queue = Buffer.from(`\r\n--${f}--\r\n`);
    return {
      corps: Buffer.concat([tete, Buffer.alloc(octets, 97), queue]),
      entetes: { 'content-type': `multipart/form-data; boundary=${f}` },
    };
  };

  it('PKI-08 : sur un site à 25 Mio, un envoi multipart de 14 Mo et de 20 Mo est accepté ; au-delà de la borne du site, 413', async () => {
    await appliquer([route('gros.bni', { corpsMaxOctets: 26_214_400 })]);
    for (const mo of [14, 20]) {
      const { corps, entetes } = multipart(mo * 1_000_000);
      const r = await requete(ip, 'gros.bni', racine, { methode: 'POST', corps, entetes });
      expect(r.statut, `${String(mo)} Mo`).toBe(200);
      expect((JSON.parse(r.corps) as { octets: number }).octets).toBeGreaterThan(mo * 1_000_000);
    }
    // Corps sans fichier (formulaire) de 1 Mo, au-delà des 128 Kio de SecRequestBodyNoFilesLimit recommandés : même borne que le site.
    const f = await requete(ip, 'gros.bni', racine, {
      methode: 'POST',
      corps: `a=${'a'.repeat(1_000_000)}`,
      entetes: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(f.statut).toBe(200);
    // Au-delà de la borne : Caddy refuse (413) dès qu'il le constate et peut couper la connexion pendant que le client
    // envoie encore (ECONNRESET / EPIPE avant la lecture de la réponse). Les deux sont un refus ; la preuve est alors
    // le journal d'accès de la passerelle : une entrée POST gros.bni au statut 413, jamais un 200 (rien n'a été transmis).
    const { corps, entetes } = multipart(26_500_000);
    const avant = refusJournalises();
    let statut = 0;
    let coupure = false;
    try {
      statut = (await requete(ip, 'gros.bni', racine, { methode: 'POST', corps, entetes })).statut;
    } catch (e) {
      const code = (e as { code?: string }).code ?? '';
      if (!['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(code) && !/socket hang up/.test(String(e))) throw e;
      coupure = true;
    }
    expect(coupure ? 0 : statut, coupure ? 'connexion coupée' : 'réponse').toBe(coupure ? 0 : 413);
    await attendre(() => refusJournalises() > avant, 20_000, 'entrée 413 du journal d’accès pour gros.bni');
    // Aucun envoi de 26,5 Mo n'a abouti : les seuls POST acceptés du site sont ceux de 14 Mo, 20 Mo et du formulaire.
    expect(statutsJournal('gros.bni', 'POST').filter((c) => c === 200)).toHaveLength(3);
  }, 240_000);
});

describe('PKI-08 — clé de limitation IPv6 au /64 (bloc map exercé dans Caddy)', () => {
  it('PKI-08 : Caddy ramène chaque adresse IPv6 à son /64 comme le calcul de référence ; les adresses d’un même /64 partagent la limite, un autre /64 a la sienne', async () => {
    const d = join(dossier, 'cle');
    mkdirSync(d, { recursive: true });
    writeFileSync(
      join(d, 'c.caddyfile'),
      [
        '{\n\tadmin off\n\tauto_https off\n}',
        ':8080 {',
        '\troute {',
        ...lignesCleDebit('{http.request.header.X-Ip}', '\t\t'),
        '\t\theader X-Cle "{cle_debit}"',
        '\t\trate_limit {\n\t\t\tzone z {\n\t\t\t\tkey {cle_debit}\n\t\t\t\tevents 3\n\t\t\t\twindow 1m\n\t\t\t}\n\t\t}',
        '\t\trespond ok',
        '\t}',
        '}',
        '',
      ].join('\n'),
    );
    const n = `a5-pass-lim-cle-${sfx}`;
    expect(
      docker([
        'run',
        '-d',
        '--name',
        n,
        '--network',
        banc.reseau,
        '--entrypoint',
        'caddy',
        '-v',
        `${d}:/c`,
        IMAGE,
        'run',
        '--config',
        '/c/c.caddyfile',
        '--adapter',
        'caddyfile',
      ]).status,
    ).toBe(0);
    const adr = docker([
      'inspect',
      '-f',
      `{{(index .NetworkSettings.Networks "${banc.reseau}").IPAddress}}`,
      n,
    ]).sortie.trim();
    const get = (xip: string): Promise<{ statut: number; cle: string }> =>
      new Promise((ok, ko) => {
        const r = httpRequest({ host: adr, port: 8080, headers: { 'x-ip': xip } }, (res) => {
          res.resume();
          res.on('end', () => {
            ok({ statut: res.statusCode ?? 0, cle: String(res.headers['x-cle'] ?? '') });
          });
        });
        r.on('error', ko);
        r.end();
      });
    await attendre(
      async () => (await get('::1').catch(() => ({ statut: 0, cle: '' }))).statut !== 0,
      30_000,
      'Caddy du banc',
    );
    await new Promise((ok) => setTimeout(ok, 100));
    const cas: [string, string][] = [
      ['2001:db8::1', '2001:db8:0:0'],
      ['2001:db8:0:1::5', '2001:db8:0:1'],
      ['2001:db8::1:0:0:1', '2001:db8:0:0'],
      ['1:2:3:4:5:6:7:8', '1:2:3:4'],
      ['1:2:3:4::8', '1:2:3:4'],
      ['1::5:6:7:8', '1:0:0:0'],
      ['0:0:0:1::7:8', '0:0:0:1'],
      ['a:b:c::1:2:3:4', 'a:b:c:0'],
      ['fd00:1234:5678:9abc:def0:1234:5678:9abc', 'fd00:1234:5678:9abc'],
      ['203.0.113.9', '203.0.113.9'],
    ];
    for (const [xip, attendue] of cas) {
      const r = await get(xip);
      expect(r.cle, xip).toBe(attendue);
      expect(r.cle, xip).toBe(clePrefixe64(xip));
    }
    // Une seule zone de 3 requêtes par minute et par /64 : quatre interfaces d'un même /64 la partagent.
    const memes = ['2001:db8:7:7::1', '2001:db8:7:7:aaaa::2', '2001:db8:7:7:0:0:0:3', '2001:db8:7:7:ffff:1:2:3'];
    const codes: number[] = [];
    for (const a of memes) codes.push((await get(a)).statut);
    expect(codes).toEqual([200, 200, 200, 429]);
    expect((await get('2001:db8:7:8::1')).statut).toBe(200);
  }, 120_000);
});

describe('PKI-08 — conservation de 720 h sur une archive réellement compressée', () => {
  it('PKI-08 : toute ligne est supprimée au plus tard 720 h après son écriture : l’archive .gz de Caddy part à la première ligne, pas à l’instant de rotation', async () => {
    const dj = join(dossier, 'rot');
    mkdirSync(dj, { recursive: true });
    chmodSync(dj, 0o777);
    writeFileSync(
      join(dj, 'c.caddyfile'),
      '{\n\tadmin off\n\tauto_https off\n}\n:8080 {\n\tlog {\n\t\toutput file /j/acces.log {\n\t\t\troll_interval 3s\n\t\t\troll_keep_for 720h\n\t\t}\n\t}\n\trespond ok\n}\n',
    );
    const n = `a5-pass-lim-rot-${sfx}`;
    expect(
      docker([
        'run',
        '-d',
        '--name',
        n,
        '--entrypoint',
        'caddy',
        '-v',
        `${dj}:/j`,
        IMAGE,
        'run',
        '--config',
        '/j/c.caddyfile',
        '--adapter',
        'caddyfile',
      ]).status,
    ).toBe(0);
    const get = (): number => docker(['exec', n, 'wget', '-qO-', 'http://127.0.0.1:8080/']).status ?? 1;
    await attendre(() => get() === 0, 20_000, 'site de rotation');
    await new Promise((ok) => setTimeout(ok, 5000));
    expect(get()).toBe(0);
    await attendre(() => readdirSync(dj).some((f) => /^acces-.*\.log\.gz$/.test(f)), 15_000, 'archive compressée');
    expect(get()).toBe(0);
    docker(['rm', '-f', n]);
    const gz = readdirSync(dj).find((f) => /^acces-.*\.log\.gz$/.test(f)) as string;
    const premiere = (texte: string): number =>
      Math.floor((JSON.parse(texte.split('\n')[0] ?? '') as { ts: number }).ts);
    const tArchive = premiere(gunzipSync(readFileSync(join(dj, gz))).toString());
    const tActif = premiere(readFileSync(join(dj, 'acces.log'), 'utf8'));
    // Défaut d'origine : la date de modification de l'archive est celle de la rotation, bien après la première ligne.
    expect(statSync(join(dj, gz)).mtimeMs / 1000).toBeGreaterThanOrEqual(tArchive);
    expect(Math.abs(statSync(join(dj, gz)).mtimeMs / 1000 - Date.now() / 1000)).toBeLessThan(120);

    const R = 720 * 3600;
    const purger = (maintenant: number): string =>
      docker([
        'run',
        '--rm',
        '--entrypoint',
        'purger-journal.sh',
        '-v',
        `${dj}:/j`,
        '-e',
        'DOSSIER_JOURNAL=/j',
        '-e',
        'DERNIERE_VALIDE=/nonexistent',
        '-e',
        'PERIODE_PURGE=3600',
        '-e',
        `MAINTENANT=${String(maintenant)}`,
        IMAGE,
      ]).sortie;
    const present = (f: string): boolean => readdirSync(dj).includes(f);
    // Avant l'échéance (720 h moins la période de purge, comptées depuis la PREMIÈRE ligne) : tout est conservé.
    expect(purger(tArchive + R - 3600 - 1)).toBe('');
    expect(present(gz)).toBe(true);
    // À l'échéance : l'archive part, bien que sa date de modification soit récente et sa dernière ligne plus jeune.
    const t = Math.max(tArchive, 0) + R - 3600;
    expect(t - tArchive).toBeLessThanOrEqual(R);
    expect(purger(t)).toBe('');
    expect(present(gz)).toBe(false);
    // Le fichier actif est jugé de même, sur sa première ligne.
    expect(statSync(join(dj, 'acces.log')).size).toBeGreaterThan(0);
    expect(purger(tActif + R - 3600 - 1)).toBe('');
    expect(statSync(join(dj, 'acces.log')).size).toBeGreaterThan(0);
    expect(purger(tActif + R - 3600)).toBe('');
    expect(statSync(join(dj, 'acces.log')).size).toBe(0);
  }, 120_000);
});
