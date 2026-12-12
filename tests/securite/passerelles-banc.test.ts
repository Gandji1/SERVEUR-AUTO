/**
 * T2-05 — passerelles HTTPS sur composants RÉELS : Caddy 2.11.9 + Coraza (règles OWASP CRS) construits par
 * infra/passerelle/Dockerfile, autorité step-ca réelle (même banc que pki-region-isolee.test.ts, intermédiaire
 * CONTRAINT de la région), keepalived réel (même image que la grappe, ADR-45). Amont : un serveur HTTP + WebSocket
 * du banc, joint par adresse IP littérale (E-14 §1). Clés et certificats éphémères, supprimés en fin d'essai.
 *
 * NON VÉRIFIÉ : compte lié EAB (step-ca du banc sans EAB) ; validation DNS-01 par PowerDNS (voie réservée aux noms
 * génériques, E-18 §3, non générée) ; VRRP sur le réseau et l'opérateur réels (banc : pont Docker) ; deux passerelles
 * qui obtiennent CHACUNE leur certificat (banc : stockage de certificats partagé entre les deux).
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  genererConfiguration,
  type DerogationWaf,
  type RoutePasserelle,
} from '../../apps/api/src/domaine/passerelles.js';
import { ouvrirAtelier, RACINE_DEPOT, type Atelier } from './pki-outils.js';

const versions = readFileSync(join(RACINE_DEPOT, 'versions.lock'), 'utf8');
const EMPREINTE = /\[step-ca\][^[]*?empreinte = (sha256:[0-9a-f]{64})/s.exec(versions)?.[1] ?? '';
const IMAGE_CA = `mirror.gcr.io/smallstep/step-ca@${EMPREINTE}`;
const sfx = randomBytes(4).toString('hex');
const RESEAU = `a5-pass-${sfx}`;
const CA = `a5-pass-ca-${sfx}`;
const GW1 = `a5-pass-gw1-${sfx}`;
const GW2 = `a5-pass-gw2-${sfx}`;
const KV1 = `a5-pass-kv1-${sfx}`;
const KV2 = `a5-pass-kv2-${sfx}`;
const HOTE_CA = 'ca.region-b.bni';
const IMAGE_GW = `a5-passerelle:test-${sfx}`;
const IMAGE_KV = `a5-keepalived:test-${sfx}`;
const J = 86_400_000;

let a: Atelier;
let dossier = '';
let racinePem: string;
let amont: Server;
let amontAdresse = '';
let ip1 = '';
let ip2 = '';
let sousReseau = '';
let derniereAnomalies: readonly string[] = [];
const dirs = (n: string): string => join(dossier, n);

const docker = (args: string[], entree?: string): { status: number | null; sortie: string } => {
  const r = spawnSync('docker', args, { encoding: 'utf8', input: entree });
  return { status: r.status, sortie: `${r.stdout}${r.stderr}` };
};

const ipDe = (nom: string): string =>
  docker(['inspect', '-f', '{{(index .NetworkSettings.Networks "' + RESEAU + '").IPAddress}}', nom]).sortie.trim();

interface Reponse {
  statut: number;
  entetes: Record<string, string | string[] | undefined>;
  corps: string;
}
interface OptionsRequete {
  chemin?: string;
  methode?: string;
  corps?: Buffer | string;
  entetes?: Record<string, string>;
  maxVersion?: 'TLSv1.2' | 'TLSv1.3';
}
/** Client HTTPS réel : adresse IP de la passerelle, nom demandé par SNI, chaîne vérifiée contre la racine du banc. */
function requete(ip: string, nom: string, o: OptionsRequete = {}): Promise<Reponse> {
  return new Promise((resolve, reject) => {
    const r = httpsRequest(
      {
        host: ip,
        port: 443,
        servername: nom,
        path: o.chemin ?? '/',
        method: o.methode ?? 'GET',
        headers: { host: nom, 'user-agent': 'banc-essai/1.0', ...(o.entetes ?? {}) },
        ca: racinePem,
        agent: false,
        maxVersion: o.maxVersion,
        timeout: 15_000,
      },
      (res) => {
        const morceaux: Buffer[] = [];
        res.on('data', (c: Buffer) => morceaux.push(c));
        res.on('end', () => {
          resolve({ statut: res.statusCode ?? 0, entetes: res.headers, corps: Buffer.concat(morceaux).toString() });
        });
      },
    );
    r.on('error', reject);
    r.on('timeout', () => r.destroy(new Error('délai dépassé')));
    r.end(o.corps);
  });
}

const FORMULAIRE = { 'content-type': 'application/x-www-form-urlencoded' };
/** Poignée de main TLS seule (aucune requête HTTP : la limite de débit n'est pas entamée) : chaîne vérifiée. */
const certificatPret = (ip: string, nom: string): Promise<boolean> =>
  new Promise((ok) => {
    const s = tlsConnect({ host: ip, port: 443, servername: nom, ca: racinePem }, () => {
      const bon = s.authorized;
      s.end();
      ok(bon);
    });
    s.on('error', () => {
      ok(false);
    });
  });
const attendre = async (cond: () => boolean | Promise<boolean>, ms: number, quoi: string): Promise<void> => {
  const fin = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > fin) throw new Error(`délai dépassé : ${quoi}`);
    await new Promise((ok) => setTimeout(ok, 500));
  }
};

const options = (maintenant: Date): Parameters<typeof genererConfiguration>[2] => ({
  maintenant,
  socketAdmin: '/run/passerelle/admin.sock',
  dossierJournal: '/var/log/passerelle',
  dossierDonnees: '/data',
  acme: { repertoire: `https://${HOTE_CA}:9000/acme/acme/directory`, racine: '/conf/racine.pem', eab: false },
});
const route = (nom: string, o: Partial<RoutePasserelle> = {}): RoutePasserelle => ({
  nom,
  amont: amontAdresse,
  enLigneLe: new Date(Date.now() - 30 * J),
  niveauCrs: 2,
  websocket: false,
  corpsMaxOctets: 1_048_576,
  debitParMinute: 600,
  actif: true,
  ...o,
});

/** Écrit la configuration générée dans le dossier de conf de la passerelle et la fait appliquer par appliquer.sh. */
function appliquer(
  gw: string,
  routes: RoutePasserelle[],
  derogations: DerogationWaf[] = [],
  nom = 'cand.caddyfile',
): { status: number | null; sortie: string } {
  const c = genererConfiguration(routes, derogations, options(new Date()));
  derniereAnomalies = c.anomalies;
  writeFileSync(join(dirs(`conf-${gw}`), nom), c.caddyfile);
  return docker(['exec', gw, 'appliquer.sh', 'appliquer', `/conf/${nom}`]);
}

function lancerPasserelle(nom: string, aliases: string[]): void {
  const base = dirs(`conf-${nom}`);
  for (const d of [`conf-${nom}`, `sock-${nom}`, `data-${nom}`, `journal-${nom}`])
    mkdirSync(dirs(d), { recursive: true });
  mkdirSync(dirs('caddy-partage'), { recursive: true });
  chmodSync(dirs(`sock-${nom}`), 0o700);
  writeFileSync(
    join(base, 'initial.caddyfile'),
    '{\n\tadmin unix//run/passerelle/admin.sock|0700\n\tstorage file_system /data/caddy\n}\n',
  );
  writeFileSync(join(base, 'racine.pem'), racinePem);
  const r = docker([
    'run',
    '-d',
    '--init',
    '--name',
    nom,
    '--network',
    RESEAU,
    ...aliases.flatMap((x) => ['--network-alias', x]),
    '-v',
    `${base}:/conf`,
    '-v',
    `${dirs(`sock-${nom}`)}:/run/passerelle`,
    '-v',
    `${dirs(`data-${nom}`)}:/data`,
    '-v',
    `${dirs('caddy-partage')}:/data/caddy`,
    '-v',
    `${dirs(`journal-${nom}`)}:/var/log/passerelle`,
    '--entrypoint',
    'sh',
    IMAGE_GW,
    '-c',
    'caddy run --config /conf/initial.caddyfile --adapter caddyfile; sleep infinity',
  ]);
  expect(r.status, r.sortie).toBe(0);
}

beforeAll(async () => {
  expect(EMPREINTE).toMatch(/^sha256:/);
  a = ouvrirAtelier();
  // Hors du dépôt : les sockets d'administration casseraient toute copie du dépôt (tests/kit).
  dossier = mkdtempSync(join(tmpdir(), 'a5-pass-'));
  chmodSync(dossier, 0o755);
  a.lancer('racine', ['racine']);
  a.lancer('intermediaire', ['racine', 'inter-region-b']);
  racinePem = readFileSync(join(a.dossier, 'racine/cert.pem'), 'utf8');

  // Images : passerelle (construction réelle par xcaddy, couches en cache) et keepalived (celui de la grappe).
  const b = spawnSync('bash', [join(RACINE_DEPOT, 'infra/passerelle/construire.sh'), IMAGE_GW], { encoding: 'utf8' });
  expect(b.status, `${b.stdout}${b.stderr}`.slice(-2000)).toBe(0);
  expect(docker(['build', '-q', '-t', IMAGE_KV, join(RACINE_DEPOT, 'infra/grappe/keepalived')]).status).toBe(0);

  expect(docker(['network', 'create', RESEAU]).status).toBe(0);
  const net = JSON.parse(docker(['network', 'inspect', RESEAU]).sortie) as {
    IPAM: { Config: { Subnet: string; Gateway: string }[] };
  }[];
  sousReseau = net[0]?.IPAM.Config[0]?.Subnet ?? '';
  const passerelleHote = net[0]?.IPAM.Config[0]?.Gateway ?? '';

  // Amont du banc : HTTP (écho) et WebSocket (écho), sur l'hôte, joint par l'adresse du pont.
  amont = createServer((req, res) => {
    const morceaux: Buffer[] = [];
    req.on('data', (c: Buffer) => morceaux.push(c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.setHeader('x-powered-by', 'amont-du-banc');
      res.setHeader('set-cookie', 'sid=COOKIE-REPONSE-789');
      res.end(
        JSON.stringify({
          url: req.url,
          methode: req.method,
          octets: Buffer.concat(morceaux).length,
          xff: req.headers['x-forwarded-for'],
          xfp: req.headers['x-forwarded-proto'],
        }),
      );
    });
  });
  amont.on('upgrade', (req, socket) => {
    const cle = String(req.headers['sec-websocket-key']);
    const accept = createHash('sha1').update(`${cle}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('data', (d: Buffer) => {
      // Trame client (masquée, < 126 octets) → trame serveur de même contenu (non masquée).
      const n = (d[1] ?? 0) & 0x7f;
      const masque = d.subarray(2, 6);
      const texte = Buffer.from(d.subarray(6, 6 + n).map((v, i) => v ^ (masque[i % 4] ?? 0)));
      socket.write(Buffer.concat([Buffer.from([0x81, n]), texte]));
    });
  });
  await new Promise<void>((ok) => amont.listen(0, '0.0.0.0', ok));
  amontAdresse = `${passerelleHote}:${String((amont.address() as AddressInfo).port)}`;

  // step-ca (autorité de la région, intermédiaire contraint) sur le réseau du banc.
  writeFileSync(join(a.dossier, 'passe'), randomBytes(18).toString('base64url'));
  spawnSync('openssl', [
    'pkcs8',
    '-topk8',
    '-v2',
    'aes-256-cbc',
    '-in',
    join(a.dossier, 'inter-region-b/cle.pem'),
    '-out',
    join(a.dossier, 'cle-chiffree.pem'),
    '-passout',
    `file:${join(a.dossier, 'passe')}`,
  ]);
  writeFileSync(
    join(a.dossier, 'ca.json'),
    JSON.stringify({
      root: '/s/racine/cert.pem',
      crt: '/s/inter-region-b/cert.pem',
      key: '/s/cle-chiffree.pem',
      address: ':9000',
      dnsNames: [HOTE_CA],
      logger: { format: 'text' },
      db: { type: 'badgerv2', dataSource: '/tmp/db' },
      authority: {
        provisioners: [
          {
            type: 'ACME',
            name: 'acme',
            challenges: ['http-01', 'tls-alpn-01'],
            claims: { minTLSCertDuration: '5m', maxTLSCertDuration: '2160h', defaultTLSCertDuration: '720h' },
          },
        ],
      },
      tls: { minVersion: 1.2, maxVersion: 1.3, renegotiation: false },
    }),
  );
  const c = docker([
    'run',
    '-d',
    '--name',
    CA,
    '--network',
    RESEAU,
    '--network-alias',
    HOTE_CA,
    '--user',
    'root',
    '--entrypoint',
    'step-ca',
    '-v',
    `${a.dossier}:/s`,
    IMAGE_CA,
    '/s/ca.json',
    '--password-file',
    '/s/passe',
  ]);
  expect(c.status, c.sortie).toBe(0);
  await attendre(() => docker(['logs', CA]).sortie.includes('Serving HTTPS'), 30_000, 'step-ca');

  lancerPasserelle(GW1, ['boutique.bni', 'limite.bni', 'ha.bni']);
  ip1 = ipDe(GW1);
  expect(ip1).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
}, 600_000);

afterAll(() => {
  for (const n of [KV1, KV2, GW1, GW2, CA]) docker(['rm', '-f', n]);
  docker(['network', 'rm', RESEAU]);
  amont.close();
  a.nettoyer();
  if (dossier !== '') rmSync(dossier, { recursive: true, force: true });
});

const routesBase = (): RoutePasserelle[] => [
  route('boutique.bni', { websocket: true }),
  route('limite.bni', { debitParMinute: 5 }),
  route('ha.bni', { websocket: true }),
];

describe('PKI-07 — configuration générée, validée, appliquée de façon atomique', () => {
  it('PKI-07 : une configuration générée est validée puis appliquée par l’API d’administration ; la dernière valide est conservée', async () => {
    const r = appliquer(GW1, routesBase());
    expect(r.status, r.sortie).toBe(0);
    const conservee = readFileSync(join(dirs(`data-${GW1}`), 'derniere-valide.caddyfile'), 'utf8');
    expect(conservee).toBe(readFileSync(join(dirs(`conf-${GW1}`), 'cand.caddyfile'), 'utf8'));
    // La passerelle sert réellement : le certificat est obtenu auprès de step-ca (PKI-03) avant la première réponse.
    for (const nom of ['boutique.bni', 'limite.bni', 'ha.bni'])
      await attendre(() => certificatPret(ip1, nom), 120_000, `certificat ACME de ${nom}`);
  }, 180_000);

  it('PKI-07 : une configuration invalide est refusée (code 2) ; la configuration en service ET la copie conservée restent intactes', async () => {
    const avant = readFileSync(join(dirs(`data-${GW1}`), 'derniere-valide.caddyfile'), 'utf8');
    writeFileSync(
      join(dirs(`conf-${GW1}`), 'mauvais.caddyfile'),
      'boutique.bni {\n\treverse_proxy\n\tdirective_inconnue_xyz\n}\n',
    );
    const r = docker(['exec', GW1, 'appliquer.sh', 'appliquer', '/conf/mauvais.caddyfile']);
    expect(r.status).toBe(2);
    expect(readFileSync(join(dirs(`data-${GW1}`), 'derniere-valide.caddyfile'), 'utf8')).toBe(avant);
    expect((await requete(ip1, 'boutique.bni')).statut).toBe(200);
  }, 60_000);

  it('PKI-07 : un rechargement que Caddy refuse (code 3) laisse la configuration en service et la copie conservée telles quelles', async () => {
    const avant = readFileSync(join(dirs(`data-${GW1}`), 'derniere-valide.caddyfile'), 'utf8');
    // Valide à la lecture, refusée au chargement : socket d'administration inexistante côté client.
    // Variante DIFFÉRENTE de la configuration en service : une copie conservée trop tôt se verrait.
    const cand = readFileSync(join(dirs(`conf-${GW1}`), 'cand.caddyfile'), 'utf8');
    writeFileSync(join(dirs(`conf-${GW1}`), 'variante.caddyfile'), `${cand}\n# variante refusée\n`);
    const r = docker([
      'exec',
      '-e',
      'SOCKET_ADMIN=/run/passerelle/absente.sock',
      GW1,
      'appliquer.sh',
      'appliquer',
      '/conf/variante.caddyfile',
    ]);
    expect(r.status).toBe(3);
    expect(readFileSync(join(dirs(`data-${GW1}`), 'derniere-valide.caddyfile'), 'utf8')).toBe(avant);
    expect((await requete(ip1, 'boutique.bni')).statut).toBe(200);
  }, 60_000);

  it('PKI-07 : l’API d’administration est sur une socket unix de mode 0700 ; aucun port d’administration sur le réseau ; une socket mal protégée est refusée', () => {
    expect(statSync(dirs(`sock-${GW1}`)).mode & 0o777).toBe(0o700);
    expect(existsSync(join(dirs(`sock-${GW1}`), 'admin.sock'))).toBe(true);
    const ecoute = docker(['exec', GW1, 'sh', '-c', 'cat /proc/net/tcp /proc/net/tcp6']).sortie;
    // 2019 = 0x07E3 : aucune écoute sur ce port, quelle que soit l'adresse.
    expect(ecoute).not.toMatch(/:07E3 /);
    chmodSync(dirs(`sock-${GW1}`), 0o755);
    const r = docker(['exec', GW1, 'appliquer.sh', 'appliquer', '/conf/cand.caddyfile']);
    chmodSync(dirs(`sock-${GW1}`), 0o700);
    expect(r.status).toBe(4);
  });

  it('PKI-07 : sans le registre, la dernière configuration valide est rechargée (restaurer)', async () => {
    const r = docker(['exec', GW1, 'appliquer.sh', 'restaurer']);
    expect(r.status, r.sortie).toBe(0);
    expect((await requete(ip1, 'boutique.bni')).statut).toBe(200);
  }, 60_000);
});

describe('PKI-03 — HTTPS obligatoire, ACME, TLS 1.2 au minimum', () => {
  it('PKI-03 : le certificat a été obtenu par ACME auprès de step-ca (chaîne de la région, nom demandé, ≤ 31 jours)', async () => {
    const cert = await new Promise<X509Certificate>((ok, ko) => {
      const s = tlsConnect({ host: ip1, port: 443, servername: 'boutique.bni', ca: racinePem }, () => {
        const raw = s.getPeerCertificate().raw;
        s.end();
        if (!s.authorized) ko(s.authorizationError);
        else ok(new X509Certificate(raw));
      });
      s.on('error', ko);
    });
    expect(cert.subjectAltName).toBe('DNS:boutique.bni');
    const jours = (new Date(cert.validTo).getTime() - new Date(cert.validFrom).getTime()) / J;
    expect(jours).toBeGreaterThan(29);
    expect(jours).toBeLessThan(31);
    expect(cert.issuer).toMatch(/Intermediate|inter|CA/i);
    expect(docker(['logs', CA]).sortie).toContain('boutique.bni');
  });

  it('PKI-03 : TLS 1.3 négocié par défaut, TLS 1.2 accepté, TLS 1.1 refusé PAR LA PASSERELLE', async () => {
    const proto = (min: string, max: string): Promise<string> =>
      new Promise((ok) => {
        const s = tlsConnect(
          {
            host: ip1,
            port: 443,
            servername: 'boutique.bni',
            ca: racinePem,
            minVersion: min as 'TLSv1',
            maxVersion: max as 'TLSv1.3',
            ciphers: 'DEFAULT@SECLEVEL=0',
          },
          () => {
            const p = s.getProtocol() ?? '';
            s.end();
            ok(p);
          },
        );
        s.on('error', (e) => {
          ok(`ERREUR ${(e as NodeJS.ErrnoException).code ?? ''} ${e.message}`);
        });
      });
    expect(await proto('TLSv1.2', 'TLSv1.3')).toBe('TLSv1.3');
    expect(await proto('TLSv1.2', 'TLSv1.2')).toBe('TLSv1.2');
    const ancien = await proto('TLSv1', 'TLSv1.1');
    // Refus venu du serveur (alerte de version de protocole), pas d'une impossibilité locale d'ouvrir TLS 1.1.
    expect(ancien).toMatch(/ERREUR .*(alert|protocol version|handshake failure)/i);
  });

  it('PKI-03 : HTTP est redirigé vers HTTPS (chemin et paramètres conservés) ; aucun contenu servi en clair', async () => {
    const r = await new Promise<{ statut: number; lieu?: string | undefined; corps: string }>((ok, ko) => {
      const q = httpRequest(
        { host: ip1, port: 80, path: '/commande?id=7', headers: { host: 'boutique.bni' } },
        (res) => {
          let c = '';
          res.on('data', (d: Buffer) => (c += d.toString()));
          res.on('end', () => {
            ok({ statut: res.statusCode ?? 0, lieu: res.headers.location, corps: c });
          });
        },
      );
      q.on('error', ko);
      q.end();
    });
    expect([301, 302, 307, 308]).toContain(r.statut);
    expect(r.lieu).toBe('https://boutique.bni/commande?id=7');
    expect(r.corps).not.toContain('amont');
  });
});

describe('PKI-08 — limites, en-têtes, WebSockets, journaux', () => {
  it('PKI-08 : en-têtes de sécurité posés ; l’en-tête Server retiré ; X-Forwarded-For du client écarté', async () => {
    const r = await requete(ip1, 'boutique.bni', { entetes: { 'x-forwarded-for': '6.6.6.6' } });
    expect(r.statut).toBe(200);
    expect(r.entetes['strict-transport-security']).toContain('max-age=');
    expect(r.entetes['x-content-type-options']).toBe('nosniff');
    expect(r.entetes['referrer-policy']).toBeDefined();
    expect(r.entetes['server']).toBeUndefined();
    const vu = JSON.parse(r.corps) as { xff: string; xfp: string };
    expect(vu.xff).not.toContain('6.6.6.6');
    expect(vu.xfp).toBe('https');
  });

  it('PKI-08 : la limite de débit (5 requêtes par minute et par adresse) répond 429 au-delà', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 9; i++) codes.push((await requete(ip1, 'limite.bni')).statut);
    expect(codes.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(codes.slice(5).every((c) => c === 429)).toBe(true);
    // Un autre site n'est pas touché : la zone est propre à chaque site.
    expect((await requete(ip1, 'boutique.bni')).statut).toBe(200);
  });

  it('PKI-08 : un corps au-delà de la borne du site (1 Mio) est refusé (413) ; en deçà il passe', async () => {
    const gros = await requete(ip1, 'boutique.bni', {
      methode: 'POST',
      corps: Buffer.alloc(1_258_291, 97),
      entetes: FORMULAIRE,
    });
    expect(gros.statut).toBe(413);
    const petit = await requete(ip1, 'boutique.bni', {
      methode: 'POST',
      corps: `a=${'a'.repeat(99_998)}`,
      entetes: FORMULAIRE,
    });
    expect(petit.statut).toBe(200);
    expect((JSON.parse(petit.corps) as { octets: number }).octets).toBe(100_000);
  });

  const ws = (ip: string, nom: string): Promise<string> =>
    new Promise((ok, ko) => {
      const s = tlsConnect({ host: ip, port: 443, servername: nom, ca: racinePem, ALPNProtocols: ['http/1.1'] }, () => {
        s.write(
          `GET /socket HTTP/1.1\r\nHost: ${nom}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      let etat = 0;
      let tampon = Buffer.alloc(0);
      s.on('data', (d: Buffer) => {
        tampon = Buffer.concat([tampon, d]);
        const fin = tampon.indexOf('\r\n\r\n');
        if (etat === 0 && fin >= 0) {
          const tete = tampon.subarray(0, fin).toString();
          if (!tete.startsWith('HTTP/1.1 101')) {
            ok(tete.split('\r\n')[0] ?? '');
            return;
          }
          etat = 1;
          tampon = tampon.subarray(fin + 4);
          const msg = Buffer.from('bonjour-ws');
          const masque = randomBytes(4);
          s.write(
            Buffer.concat([
              Buffer.from([0x81, 0x80 | msg.length]),
              masque,
              Buffer.from(msg.map((v, i) => v ^ (masque[i % 4] ?? 0))),
            ]),
          );
        }
        if (etat === 1 && tampon.length >= 2 + 10) {
          ok(`ECHO ${tampon.subarray(2, 12).toString()}`);
          s.destroy();
        }
      });
      s.on('error', ko);
      setTimeout(() => {
        ko(new Error('WebSocket : délai dépassé'));
      }, 10_000);
    });

  it('PKI-08 : un WebSocket traverse la passerelle (écho réel) sur un site qui le déclare, et est refusé (400) sur un site qui ne le déclare pas', async () => {
    expect(await ws(ip1, 'boutique.bni')).toBe('ECHO bonjour-ws');
    expect(await ws(ip1, 'limite.bni')).toBe('HTTP/1.1 400 Bad Request');
  });

  it('PKI-08 : le journal d’accès existe, est en JSON, tourne avec conservation limitée et ne contient ni Authorization ni Cookie', async () => {
    await requete(ip1, 'boutique.bni', {
      chemin: '/journal-essai',
      entetes: { authorization: 'Bearer SECRET-DE-TEST-123', cookie: 'sid=COOKIE-DE-TEST-456' },
    });
    const texte = readFileSync(join(dirs(`journal-${GW1}`), 'acces.log'), 'utf8');
    const lignes = texte
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { request?: { uri?: string; host?: string } });
    expect(lignes.some((l) => l.request?.uri === '/journal-essai' && l.request.host === 'boutique.bni')).toBe(true);
    expect(texte).not.toContain('SECRET-DE-TEST-123');
    expect(texte).not.toContain('COOKIE-DE-TEST-456');
    expect(texte).not.toContain('COOKIE-REPONSE-789');
    expect(readFileSync(join(dirs(`data-${GW1}`), 'derniere-valide.caddyfile'), 'utf8')).toContain(
      'roll_keep_for 720h',
    );
  });
});

describe('SEC-10 — pare-feu applicatif Coraza + règles OWASP CRS, détection puis blocage', () => {
  const ATTAQUE_N1 = '/?x=<script>alert(1)</script>';
  const ATTAQUE_N2 = '/?a=1%20or%201'; // règle CRS 942390, niveau de paranoïa 2
  const journalWaf = (): string => docker(['logs', GW1]).sortie;
  const bloque = async (chemin: string): Promise<number> => (await requete(ip1, 'boutique.bni', { chemin })).statut;

  it('SEC-10 : à la mise en ligne, le niveau 1 bloque ; le niveau 2 est évalué et journalisé SANS bloquer (détection)', async () => {
    const r = appliquer(GW1, [
      route('boutique.bni', { websocket: true, enLigneLe: new Date() }),
      route('limite.bni', { debitParMinute: 5 }),
      route('ha.bni', { websocket: true }),
    ]);
    expect(r.status, r.sortie).toBe(0);
    expect(await bloque('/?q=bonjour')).toBe(200);
    expect(await bloque(ATTAQUE_N1)).toBe(403);
    expect(await bloque('/?a=sleep(5)')).toBe(403);
    const avant = journalWaf().length;
    expect(await bloque(ATTAQUE_N2)).toBe(200);
    const nouveau = journalWaf().slice(avant);
    expect(nouveau).toContain('id \\"942390\\"');
    expect(nouveau).toContain('paranoia-level/2');
    expect(nouveau).toMatch(/Inbound Scores: blocking=0, detection=5,/);
  }, 90_000);

  it('SEC-10 : à J+14, le niveau 2 bloque sans autre intervention qu’une régénération', async () => {
    const r = appliquer(GW1, [
      route('boutique.bni', { websocket: true, enLigneLe: new Date(Date.now() - 14 * J - 1000) }),
      route('limite.bni', { debitParMinute: 5 }),
      route('ha.bni', { websocket: true }),
    ]);
    expect(r.status, r.sortie).toBe(0);
    expect(await bloque(ATTAQUE_N2)).toBe(403);
    expect(await bloque(ATTAQUE_N1)).toBe(403);
    expect(await bloque('/?q=bonjour')).toBe(200);
  }, 90_000);

  it('SEC-10 : une dérogation approuvée et datée maintient le blocage au niveau 1 ; expirée, elle ne vaut plus', async () => {
    const enLigneLe = new Date(Date.now() - 20 * J);
    const derog = (fin: Date, approuveePar: string): DerogationWaf => ({
      nom: 'boutique.bni',
      niveauBloquantMax: 1,
      motif: 'faux positifs du formulaire (dérogation du banc)',
      approuveePar,
      approuveeLe: new Date(Date.now() - 6 * J),
      valableJusqu: fin,
    });
    const routes = [
      route('boutique.bni', { websocket: true, enLigneLe }),
      route('limite.bni', { debitParMinute: 5 }),
      route('ha.bni', { websocket: true }),
    ];
    expect(appliquer(GW1, routes, [derog(new Date(Date.now() + 5 * J), 'approbateur du banc')]).status).toBe(0);
    expect(await bloque(ATTAQUE_N2)).toBe(200);
    expect(await bloque(ATTAQUE_N1)).toBe(403);
    // Expirée, ou sans approbateur : retour au blocage du niveau visé.
    expect(appliquer(GW1, routes, [derog(new Date(Date.now() - 1000), 'approbateur du banc')]).status).toBe(0);
    expect(derniereAnomalies.join()).toContain('dérogation ignorée (expirée)');
    expect(await bloque(ATTAQUE_N2)).toBe(403);
    expect(appliquer(GW1, routes, [derog(new Date(Date.now() + 5 * J), '')]).status).toBe(0);
    expect(derniereAnomalies.join()).toContain('dérogation ignorée');
    expect(await bloque(ATTAQUE_N2)).toBe(403);
  }, 120_000);
});

describe('PKI-09 — deux passerelles par région, adresse flottante (VRRP)', () => {
  let vip = '';
  const porte = (gw: string): boolean =>
    docker(['exec', gw, 'ip', '-4', 'addr', 'show', 'eth0']).sortie.includes(`${vip}/`);

  it('PKI-09 : une seule passerelle porte l’adresse virtuelle ; elle sert HTTPS sous le nom du site', async () => {
    // Deuxième passerelle : même configuration générée, stockage de certificats partagé (banc).
    lancerPasserelle(GW2, []);
    ip2 = ipDe(GW2);
    const routes = [
      route('boutique.bni', { websocket: true }),
      route('limite.bni', { debitParMinute: 5 }),
      route('ha.bni', { websocket: true }),
    ];
    expect(appliquer(GW1, routes).status).toBe(0);
    expect(appliquer(GW2, routes).status).toBe(0);
    await attendre(
      async () =>
        (await requete(ip2, 'ha.bni').then(
          (x) => x.statut,
          () => 0,
        )) === 200,
      90_000,
      'passerelle 2 prête',
    );

    const base = sousReseau.replace(/\.\d+\/\d+$/, '');
    vip = `${base}.250`;
    const prefixe = sousReseau.split('/')[1] ?? '16';
    const modele = readFileSync(join(RACINE_DEPOT, 'infra/passerelle/keepalived/keepalived.conf.modele'), 'utf8');
    for (const [kv, gw, ip, pair, prio] of [
      [KV1, GW1, ip1, ip2, 150],
      [KV2, GW2, ip2, ip1, 140],
    ] as const) {
      const conf = modele
        .replace('@INTERFACE@', 'eth0')
        .replace('@ROUTEUR@', '61')
        .replace('@PRIORITE@', String(prio))
        .replace('@IP@', ip)
        .replace('@PAIRS@', `    ${pair}`)
        .replace('@VIP@', `${vip}/${prefixe}`);
      writeFileSync(join(dossier, `${kv}.conf`), conf);
      const r = docker([
        'run',
        '-d',
        '--name',
        kv,
        '--network',
        `container:${gw}`,
        '--cap-add',
        'NET_ADMIN',
        '--cap-add',
        'NET_RAW',
        '--cap-add',
        'NET_BROADCAST',
        '-v',
        `${join(dossier, `${kv}.conf`)}:/etc/keepalived/keepalived.conf:ro`,
        IMAGE_KV,
      ]);
      expect(r.status, r.sortie).toBe(0);
    }
    await attendre(() => porte(GW1) || porte(GW2), 30_000, 'élection VRRP');
    expect([GW1, GW2].filter(porte)).toHaveLength(1);
    expect(porte(GW1)).toBe(true); // priorité la plus haute
    const r = await requete(vip, 'ha.bni', { chemin: '/via-vip' });
    expect(r.statut).toBe(200);
    expect((JSON.parse(r.corps) as { url: string }).url).toBe('/via-vip');
  }, 240_000);

  it('PKI-09 : la panne de la passerelle qui porte l’adresse (processus Caddy tué) la fait reprendre par l’autre en moins de 10 s ; le service continue sous la même adresse', async () => {
    const essais: { t: number; ok: boolean }[] = [];
    const sondage = { actif: true };
    const sonde = (async (): Promise<void> => {
      while (sondage.actif) {
        const t = Date.now();
        const ok = await requete(vip, 'ha.bni').then(
          (x) => x.statut === 200,
          () => false,
        );
        essais.push({ t, ok });
        await new Promise((r) => setTimeout(r, 200));
      }
    })();
    await new Promise((r) => setTimeout(r, 1000));
    const debut = Date.now();
    expect(docker(['exec', GW1, 'pkill', 'caddy']).status).toBe(0);
    await attendre(() => porte(GW2) && !porte(GW1), 20_000, 'reprise de l’adresse par la passerelle 2');
    const repris = Date.now() - debut;
    await attendre(
      () => essais.slice(-3).every((e) => e.ok) && essais.length > 5 && (essais.at(-1)?.t ?? 0) > debut + repris,
      20_000,
      'service rétabli',
    );
    sondage.actif = false;
    await sonde;
    // Coupure observée : du premier échec à la première réussite suivante.
    const premierEchec = essais.find((e) => e.t >= debut && !e.ok);
    const reussiteApres = premierEchec === undefined ? undefined : essais.find((e) => e.t > premierEchec.t && e.ok);
    const coupureMs = premierEchec === undefined ? 0 : (reussiteApres?.t ?? Number.POSITIVE_INFINITY) - premierEchec.t;
    expect(repris).toBeLessThan(10_000);
    expect(coupureMs).toBeLessThan(10_000);
    expect((await requete(vip, 'ha.bni')).statut).toBe(200);
  }, 120_000);
});

describe('T2-05 — les fichiers livrés sont ceux que les essais exécutent', () => {
  it('PKI-07 : le Dockerfile fige les modules (versions.lock) et la configuration générée est validée par le Caddy construit', () => {
    const d = readFileSync(join(RACINE_DEPOT, 'infra/passerelle/Dockerfile'), 'utf8');
    for (const [section, motif] of [
      ['coraza-caddy', /coraza-caddy\/v2@(v[\d.]+)/],
      ['caddy-dns-powerdns', /caddy-dns\/powerdns@(v[\d.]+)/],
      ['caddy-ratelimit', /caddy-ratelimit@(v[\d.]+)/],
    ] as const) {
      const v = motif.exec(d)?.[1];
      expect(v, section).toBeDefined();
      expect(versions, section).toMatch(
        new RegExp(`\\[${section}\\][^[]*version = ${(v ?? '').replace(/\./g, '\\.')}`),
      );
    }
    expect(readdirSync(join(RACINE_DEPOT, 'infra/passerelle')).sort()).toEqual(
      expect.arrayContaining(['Dockerfile', 'appliquer.sh', 'construire.sh', 'keepalived']),
    );
  });
});
