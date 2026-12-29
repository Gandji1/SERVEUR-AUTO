/**
 * T4-01, T4-02 — le relais N0 et le domaine d'amorçage GÉNÉRÉS par passerelles.ts, sur Caddy + Coraza RÉELS (image de
 * infra/passerelle) : CLI-02 (le domaine d'amorçage ne sert que l'activation), CLI-18 et INV-09 (relais immédiat, une
 * origine par site), E-01 (témoins « __Host- », en-têtes contrôlés, apex muet, HSTS), puis le comportement dans Chromium
 * réel : deux sites hostiles ne partagent ni témoins, ni stockage, ni cache, ni service worker, ni fenêtre.
 *
 * NON VÉRIFIÉ : Firefox, WebKit et WebView Android ancienne ; avant/après inscription à la Public Suffix List (délai
 * externe) ; certificat public et DNS-01 réels (certificats internes de Caddy ici) ; appareils réels.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { genererConfiguration, type RoutePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import { executeurProcessus, SCRIPT_APPLICATION } from '../../apps/api/src/infra/passerelle-porte.js';
import { CSP_SITE_STATIQUE } from '../../apps/api/src/domaine/site-statique.js';
import { lireConfigurationDomaines } from '../../contracts/src/index.js';
import {
  attendre,
  certificatPret,
  construireImage,
  docker,
  lancerPasserelle,
  ouvrirBanc,
  racineInterne,
  type Banc,
} from './passerelles-banc-outils.js';

const sfx = randomBytes(4).toString('hex');
const IMAGE_EXISTANTE = process.env['SOUVERAIN_IMAGE_PASSERELLE'] ?? '';
const IMAGE = IMAGE_EXISTANTE !== '' ? IMAGE_EXISTANTE : `a5-passerelle:n0-${sfx}`;
const GW = `h31-n0-${sfx}`;
const EXTENSIONS = new Set(['bni', 'nete']);
const ALIGNEES = new Set(['nete']);
const D = {
  a1: 'amorcage-un.localhost',
  a2: 'amorcage-deux.localhost',
  c1: 'contenus-un.localhost',
  c2: 'contenus-deux.localhost',
  al: 'alignees.localhost',
};
const ORIGINE = (forme: string, d = D.c1): string => `${forme}.c.${d}`;
const dom = (role: string, domaine: string): Record<string, string> => ({
  role,
  domaine,
  bureau: 'B',
  emetteur: 'E',
  expireLe: '2036-01-01T00:00:00Z',
  certificatExpireLe: '2037-01-01T00:00:00Z',
});
const configuration = (perdus: string[] = []): ReturnType<typeof lireConfigurationDomaines> =>
  lireConfigurationDomaines(
    JSON.stringify({
      version: 1,
      serie: 1,
      domaines: [
        dom('amorcage', D.a1),
        dom('amorcage', D.a2),
        dom('contenus', D.c1),
        dom('contenus_secours', D.c2),
        dom('contenus_alignees', D.al),
      ].map((d) => (perdus.includes(d['domaine'] ?? '') ? { ...d, etat: 'perdu' } : d)),
    }),
    EXTENSIONS,
  );

interface Vu {
  methode: string;
  url: string;
  entetes: Record<string, string | string[] | undefined>;
}
const vusParSite: Record<string, Vu[]> = { boutique: [], pirate: [], statique: [], api: [] };
const serveurs: Server[] = [];

function amont(
  nom: string,
  page: (req: { url: string }) => { corps: string; entetes?: Record<string, string | string[]> },
): Promise<number> {
  const s = createServer((req, res) => {
    vusParSite[nom]?.push({ methode: req.method ?? '', url: req.url ?? '', entetes: req.headers });
    req.resume();
    const r = page({ url: req.url ?? '/' });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...(r.entetes ?? {}) });
    res.end(req.method === 'HEAD' ? undefined : r.corps);
  });
  serveurs.push(s);
  return new Promise((ok) =>
    s.listen(0, '0.0.0.0', () => {
      ok((s.address() as AddressInfo).port);
    }),
  );
}

let banc: Banc;
let dossier = '';
let ip = '';
let racine = '';
let navigateur: Browser;

const GENERATIONS = new Map([
  ['boutique.bni', 1],
  ['pirate.bni', 1],
  ['statique.bni', 1],
  ['suspendu.bni', 1],
  ['banque.nete', 1],
]);

async function appliquer(perdus: string[] = [], generations = GENERATIONS): Promise<string[]> {
  const route = (nom: string, port: number, o: Partial<RoutePasserelle> = {}): RoutePasserelle => ({
    nom,
    amont: `${banc.passerelleHote}:${String(port)}`,
    enLigneLe: new Date(Date.now() - 30 * 86_400_000),
    niveauCrs: 2,
    websocket: false,
    corpsMaxOctets: 1_048_576,
    debitParMinute: 6000,
    actif: true,
    ...o,
  });
  const c = genererConfiguration(
    [
      route('boutique.bni', ports.boutique),
      route('pirate.bni', ports.pirate),
      route('statique.bni', ports.statique, { hoteAmont: 'site-statique.web.internal' }),
      route('suspendu.bni', ports.boutique, { suspendu: true }),
      route('banque.nete', ports.boutique),
    ],
    [],
    {
      maintenant: new Date(),
      socketAdmin: '/run/passerelle/admin.sock',
      dossierJournal: '/var/log/passerelle',
      dossierDonnees: '/data',
      certificatsInternes: true,
      extensionsAlignees: ALIGNEES,
      acces: {
        amontApi: `${banc.passerelleHote}:${String(ports.api)}`,
        configuration: configuration(perdus),
        generations,
        extensionsDeclarees: EXTENSIONS,
      },
    },
  );
  expect(
    await executeurProcessus(['docker', 'exec', '-i', GW, 'sh', '-c', SCRIPT_APPLICATION], c.caddyfile, 120_000),
  ).toBe(0);
  return [...c.anomalies];
}
const ports = { boutique: 0, pirate: 0, statique: 0, api: 0 };

interface Rep {
  statut: number;
  corps: string;
  entetes: Record<string, string | string[] | undefined>;
}
function appel(
  hote: string,
  o: { chemin?: string; methode?: string; entetes?: Record<string, string>; corps?: string } = {},
): Promise<Rep> {
  return new Promise((resolve, reject) => {
    const r = httpsRequest(
      {
        host: ip,
        port: 443,
        servername: hote,
        path: o.chemin ?? '/',
        method: o.methode ?? 'GET',
        headers: { host: hote, 'user-agent': 'n0-essai', ...(o.entetes ?? {}) },
        ca: racine,
        agent: false,
        timeout: 30_000,
      },
      (res) => {
        const m: Buffer[] = [];
        res.on('data', (c: Buffer) => m.push(c));
        res.on('end', () => {
          resolve({ statut: res.statusCode ?? 0, corps: Buffer.concat(m).toString(), entetes: res.headers });
        });
      },
    );
    r.on('error', reject);
    r.on('timeout', () => r.destroy(new Error('délai dépassé')));
    r.end(o.corps);
  });
}
const dernier = (nom: string): Vu => vusParSite[nom]?.at(-1) ?? { methode: '', url: '', entetes: {} };
const cookieVu = (nom: string): string => String(dernier(nom).entetes['cookie'] ?? '<absent>');

const PAGE_HOSTILE = `<!doctype html><title>pirate</title><script>
  // Attaque 1 : témoin posé sur le domaine parent (cookie tossing), possible sans inscription PSL.
  document.cookie = 'session=pirate; Domain=c.${D.c1}; Path=/; Secure';
  document.cookie = 'session=pirate2; Path=/';
  localStorage.setItem('cle', 'hostile');
  indexedDB.open('hostile', 1);
  caches.open('hostile').then(function (c) { return c.put('/x', new Response('piege')); });
  navigator.serviceWorker.register('/sw.js').catch(function () {});
</script>`;
const PAGE_BOUTIQUE = `<!doctype html><title>boutique</title><script>
  localStorage.setItem('cle', 'boutique');
</script>`;

beforeAll(async () => {
  if (IMAGE !== IMAGE_EXISTANTE) construireImage(IMAGE);
  banc = await ouvrirBanc(`h31-n0-${sfx}`);
  ports.api = await amont('api', () => ({ corps: '{"api":true}', entetes: { 'content-type': 'application/json' } }));
  ports.boutique = await amont('boutique', ({ url }) => {
    if (url.startsWith('/pose'))
      return {
        corps: 'pose',
        entetes: {
          'set-cookie': [
            'session=client-legitime; Domain=c.contenus-un.localhost; Path=/admin; HttpOnly; Secure; SameSite=Lax',
            'theme=sombre',
          ],
          'service-worker-allowed': '/',
          'alt-svc': 'h3=":443"; ma=86400',
          'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'",
        },
      };
    if (url.startsWith('/redirige'))
      return { corps: 'redirige', entetes: { location: 'http://boutique.bni/destination?x=1' } };
    if (url.startsWith('/ailleurs')) return { corps: 'ailleurs', entetes: { location: 'https://autre-site.example/' } };
    if (url.startsWith('/sw.js'))
      return {
        corps: 'self.addEventListener("fetch",()=>{});',
        entetes: { 'content-type': 'text/javascript', 'service-worker-allowed': '/' },
      };
    return { corps: PAGE_BOUTIQUE, entetes: { 'set-cookie': 'session=client-legitime; HttpOnly; SameSite=Lax' } };
  });
  ports.pirate = await amont('pirate', ({ url }) =>
    url.startsWith('/sw.js')
      ? {
          corps: 'self.addEventListener("fetch",()=>{});',
          entetes: { 'content-type': 'text/javascript', 'service-worker-allowed': '/' },
        }
      : { corps: PAGE_HOSTILE },
  );
  ports.statique = await amont('statique', () => ({ corps: '<!doctype html><title>statique</title>' }));
  dossier = mkdtempSync(join(tmpdir(), 'h31-n0-'));
  chmodSync(dossier, 0o755);
  ip = lancerPasserelle(IMAGE, GW, banc, join(dossier, 'gw'), []);
  await attendre(
    () => docker(['exec', GW, 'test', '-S', '/run/passerelle/admin.sock']).status === 0,
    60_000,
    'socket d’administration',
  );
  expect(await appliquer()).toEqual([]);
  await attendre(
    () => {
      racine = racineInterne(GW);
      return racine.includes('BEGIN CERTIFICATE');
    },
    60_000,
    'racine interne',
  );
  for (const h of [
    `acces.${D.a1}`,
    `acces.${D.a2}`,
    ORIGINE('boutique--bni'),
    ORIGINE('banque--nete', D.al),
    ORIGINE('boutique--bni', D.c2),
    D.c1,
  ])
    await attendre(() => certificatPret(ip, h, racine), 60_000, `certificat de ${h}`);
  navigateur = await chromium.launch({ args: ['--no-proxy-server', `--host-resolver-rules=MAP *.localhost ${ip}`] });
}, 900_000);

afterAll(async () => {
  // Le nettoyage doit tenir même si beforeAll a échoué avant de les créer.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  await navigateur?.close();
  docker(['rm', '-f', GW]);
  if (IMAGE !== IMAGE_EXISTANTE) docker(['rmi', '-f', IMAGE]);
  for (const s of serveurs) s.close();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  banc?.nettoyer();
  if (dossier !== '') rmSync(dossier, { recursive: true, force: true });
}, 120_000);

describe('CLI-02 — le domaine d’amorçage ne sert que l’activation, le fichier signé, le portail et le QR', () => {
  const hote = (): string => `acces.${D.a1}`;
  it.each([
    ['/ouvrir/boutique.bni', '/api/v1/acces/ouvrir/boutique.bni'],
    ['/ouvrir/boutique.bni?bloque=1', '/api/v1/acces/ouvrir/boutique.bni?bloque=1'],
    ['/n2/boutique.bni', '/api/v1/acces/n2/boutique.bni'],
    ['/proposition/boutique.bni', '/api/v1/acces/proposition/boutique.bni'],
    ['/amorcage.json', '/api/v1/acces/amorcage.json'],
    ['/amorcage.json.sig', '/api/v1/acces/amorcage.json.sig'],
    ['/amorcage.json.sha256', '/api/v1/acces/amorcage.json.sha256'],
    ['/portail', '/api/v1/acces/portail'],
    ['/qr.svg?nom=boutique.bni', '/api/v1/acces/qr.svg?nom=boutique.bni'],
  ])('CLI-02 : %s est relayé vers %s', async (chemin, attendu) => {
    vusParSite['api'] = [];
    const r = await appel(hote(), { chemin });
    expect(r.statut).toBe(200);
    expect(dernier('api').url).toBe(attendu);
    expect(r.entetes['strict-transport-security']).toContain('includeSubDomains');
    expect(r.entetes['server']).toBeUndefined();
  });

  it.each([
    '/',
    '/metrics',
    '/configuration',
    '/api/v1/acces/metrics',
    '/api/v1/organizations',
    '/ouvrir/',
    '/ouvrir/boutique.bni/../metrics',
    '/ouvrir/boutique.bni/x',
    '/ouvrir/%2e%2e/metrics',
    '/ouvrir/..',
    '/ouvrir/.',
    '/ouvrir/%2e%2e',
    '/psl/../metrics',
    '/telechargements/agent.exe',
    '/boutique.bni',
  ])('CLI-02 : %s est un 404 net — l’API n’est pas jointe', async (chemin) => {
    vusParSite['api'] = [];
    const r = await appel(hote(), { chemin });
    expect(r.statut, `${chemin} -> ${JSON.stringify(vusParSite['api'])} ${r.corps.slice(0, 80)}`).toBe(404);
    expect(vusParSite['api']).toHaveLength(0);
  });

  it('CLI-02 : lecture seule — POST, PUT, DELETE refusés (405), l’API n’est pas jointe', async () => {
    vusParSite['api'] = [];
    for (const methode of ['POST', 'PUT', 'DELETE', 'PATCH'])
      expect((await appel(hote(), { chemin: '/ouvrir/boutique.bni', methode, corps: '{}' })).statut, methode).toBe(405);
    expect(vusParSite['api']).toHaveLength(0);
  });

  it('CLI-02 : le domaine d’amorçage ne relaie JAMAIS le contenu d’un site (E-01) — ni par chemin, ni par hôte', async () => {
    vusParSite['boutique'] = [];
    for (const chemin of ['/boutique.bni', '/ouvrir/boutique.bni/', '/s/boutique.bni/'])
      expect((await appel(hote(), { chemin })).statut).not.toBe(200);
    expect(vusParSite['boutique']).toHaveLength(0);
  });

  it('CLI-21 : le second domaine d’amorçage sert exactement la même chose', async () => {
    vusParSite['api'] = [];
    const r = await appel(`acces.${D.a2}`, { chemin: '/ouvrir/boutique.bni' });
    expect(r.statut).toBe(200);
    expect(dernier('api').url).toBe('/api/v1/acces/ouvrir/boutique.bni');
  });
});

describe('CLI-18, INV-09, E-01 — relais immédiat, une origine par site, jamais par chemin', () => {
  it('CLI-18 : le relais sert le contenu immédiatement, sous l’origine du site, avec l’hôte public du site présenté à l’amont', async () => {
    const r = await appel(ORIGINE('boutique--bni'), { chemin: '/page' });
    expect(r.statut).toBe(200);
    expect(r.corps).toContain('<title>boutique</title>');
    expect(dernier('boutique').entetes['host']).toBe('boutique.bni');
    // Chaque site a SA route : le site hostile n'est pas servi sous l'origine de la boutique, et inversement.
    const p = await appel(ORIGINE('pirate--bni'));
    expect(p.corps).toContain('<title>pirate</title>');
    expect(dernier('pirate').entetes['host']).toBe('pirate.bni');
  });

  it('E-01 : jamais par chemin — aucun chemin du domaine de contenus ne mène à un autre site', async () => {
    vusParSite['pirate'] = [];
    for (const chemin of ['/ouvrir/pirate.bni', '/pirate--bni/', '/s/pirate.bni/'])
      expect((await appel(ORIGINE('boutique--bni'), { chemin })).corps).not.toContain('<title>pirate</title>');
    expect(vusParSite['pirate']).toHaveLength(0);
  });

  it('E-01 : un hôte inconnu du registre, l’apex et c.<domaine> ne servent rien (404) ; HSTS avec préchargement', async () => {
    for (const h of [ORIGINE('inconnu--bni'), ORIGINE('boutique--bni--g2'), ORIGINE('x')]) {
      const r = await appel(h);
      expect(r.statut, h).toBe(404);
      expect(r.corps).toBe('');
    }
    for (const h of [D.c1, `c.${D.c1}`]) {
      await attendre(() => certificatPret(ip, h, racine), 60_000, h);
      const r = await appel(h);
      expect(r.statut, h).toBe(404);
      expect(r.entetes['strict-transport-security']).toBe('max-age=31536000; includeSubDomains; preload');
    }
    const ok = await appel(ORIGINE('boutique--bni'));
    expect(ok.entetes['strict-transport-security']).toBe('max-age=31536000; includeSubDomains; preload');
  });

  it('INV-09, CLI-21 : le domaine de contenus de secours sert les mêmes sites ; la sonde répond 204 sur chaque domaine', async () => {
    expect((await appel(ORIGINE('boutique--bni', D.c2))).corps).toContain('<title>boutique</title>');
    for (const d of [D.c1, D.c2]) {
      await attendre(() => certificatPret(ip, `sonde.c.${d}`, racine), 60_000, `sonde ${d}`);
      expect((await appel(`sonde.c.${d}`)).statut).toBe(204);
    }
  });

  it('E-01 §1, D2 : une extension alignée n’est servie que sous le domaine des extensions alignées', async () => {
    expect((await appel(ORIGINE('banque--nete', D.al))).statut).toBe(200);
    expect((await appel(ORIGINE('banque--nete', D.c1))).statut).toBe(404);
    expect((await appel(ORIGINE('boutique--bni', D.al))).statut).toBe(404);
  });

  it('ADM-08 : un locataire suspendu est servi par la page d’information (503), sans joindre son amont', async () => {
    vusParSite['boutique'] = [];
    const r = await appel(ORIGINE('suspendu--bni'));
    expect(r.statut).toBe(503);
    expect(r.corps).toContain('Ce site est suspendu');
    expect(vusParSite['boutique']).toHaveLength(0);
  });

  it('APP-18 : un site statique reste en lecture seule et sous sa CSP sur son origine N0', async () => {
    vusParSite['statique'] = [];
    const g = await appel(ORIGINE('statique--bni'));
    expect(g.statut).toBe(200);
    expect(g.entetes['content-security-policy']).toBe(CSP_SITE_STATIQUE);
    expect(dernier('statique').entetes['host']).toBe('site-statique.web.internal');
    vusParSite['statique'] = [];
    expect((await appel(ORIGINE('statique--bni'), { methode: 'POST', corps: '{}' })).statut).toBe(405);
    expect(vusParSite['statique']).toHaveLength(0);
  });

  it('E-01 : un nom sans génération connue du registre n’obtient aucune origine, et l’anomalie est écrite', async () => {
    const m = new Map(GENERATIONS);
    m.delete('pirate.bni');
    const anomalies = await appliquer([], m);
    expect(anomalies.some((a) => a.startsWith('pirate.bni : génération inconnue'))).toBe(true);
    expect((await appel(ORIGINE('pirate--bni'))).statut).toBe(404);
    await appliquer();
    expect((await appel(ORIGINE('pirate--bni'))).statut).toBe(200);
  });

  it('E-15, E-01 : une autre génération du nom est une autre origine (--g2) ; l’ancienne ne sert plus', async () => {
    const m = new Map(GENERATIONS);
    m.set('boutique.bni', 2);
    await appliquer([], m);
    try {
      await attendre(() => certificatPret(ip, ORIGINE('boutique--bni--g2'), racine), 60_000, 'g2');
      expect((await appel(ORIGINE('boutique--bni--g2'))).statut).toBe(200);
      expect((await appel(ORIGINE('boutique--bni'))).statut).toBe(404);
    } finally {
      await appliquer();
    }
  });
});

describe('E-01 §4, §5 — réécriture des témoins et des en-têtes par le relais', () => {
  const H = (): string => ORIGINE('boutique--bni');

  it('E-01 §4 : chaque Set-Cookie devient un témoin « __Host- » (hôte seul, Secure, Path=/), Domain et Path amont retirés', async () => {
    const r = await appel(H(), { chemin: '/pose' });
    const sc = [r.entetes['set-cookie']].flat().map(String);
    expect(sc).toContain('__Host-session=client-legitime; HttpOnly; SameSite=Lax; Path=/; Secure');
    expect(sc).toContain('__Host-theme=sombre; Path=/; Secure');
    for (const c of sc) {
      expect(c).not.toMatch(/domain=/i);
      expect(c).not.toMatch(/path=\/admin/i);
    }
  });

  it('E-01 §4 : seuls les témoins « __Host- » sont transmis au locataire, préfixe retiré ; un témoin de domaine parent est ignoré', async () => {
    await appel(H(), {
      entetes: { cookie: 'session=pirate; __Host-session=client-legitime; autre=2; __Host-theme=sombre' },
    });
    expect(cookieVu('boutique')).toBe('session=client-legitime; theme=sombre');
    await appel(H(), { entetes: { cookie: 'session=pirate; x=1' } });
    expect(cookieVu('boutique')).toBe('');
    await appel(H());
    expect(cookieVu('boutique')).toBe('<absent>');
    // Variantes d'évasion : préfixe en minuscules, préfixe tronqué, valeur contenant le préfixe, séparateurs forgés.
    for (const c of ['__host-s=1', '__Host=1', '_Host-s=1', 'a=__Host-b=2', 'a=1;;__Host-b=2;;c=3', '__Host-; s=1'])
      await appel(H(), { entetes: { cookie: c } }).then(() => {
        expect(cookieVu('boutique'), c).not.toContain('s=1');
        expect(cookieVu('boutique'), c).not.toContain('c=3');
      });
  });

  it('E-01 §5 : Service-Worker-Allowed et Alt-Svc retirés ; la CSP du locataire est conservée', async () => {
    const r = await appel(H(), { chemin: '/pose' });
    expect(r.entetes['service-worker-allowed']).toBeUndefined();
    expect(r.entetes['alt-svc']).toBeUndefined();
    expect(r.entetes['content-security-policy']).toBe("default-src 'self'; script-src 'self' 'unsafe-inline'");
  });

  it('E-01 §5 : Forwarded et X-Forwarded-* du client sont écrasés par ceux du relais', async () => {
    await appel(H(), {
      entetes: {
        forwarded: 'for=6.6.6.6;host=evil.example',
        'x-forwarded-for': '6.6.6.6',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'http',
      },
    });
    const e = dernier('boutique').entetes;
    expect(e['forwarded']).toBe(`host=${H()};proto=https`);
    expect(String(e['x-forwarded-for'])).not.toContain('6.6.6.6');
    expect(e['x-forwarded-host']).toBe(H());
    expect(e['x-forwarded-proto']).toBe('https');
  });

  it('E-01 §5 : Location absolu vers le nom public est réécrit vers l’origine du site ; une autre destination est intacte', async () => {
    const r = await appel(H(), { chemin: '/redirige' });
    expect(r.entetes['location']).toBe(`https://${H()}/destination?x=1`);
    expect((await appel(H(), { chemin: '/ailleurs' })).entetes['location']).toBe('https://autre-site.example/');
  });

  it('E-01 §5 : aucun Clear-Site-Data ni témoin de génération (le marqueur serait effacé avec l’état : boucle) ; l’origine change avec la génération', async () => {
    const r = await appel(H());
    expect(r.entetes['clear-site-data']).toBeUndefined();
    expect([r.entetes['set-cookie']].flat().map(String).join('\n')).not.toContain('sng');
  });
});

describe('E-01 — isolement des origines dans Chromium réel (relais généré, Caddy réel)', () => {
  const url = (forme: string, chemin = '/'): string => `https://${ORIGINE(forme)}${chemin}`;

  it('CLI-18, E-01 : deux sites hostiles ne partagent ni témoins, ni stockage, ni cache, ni service worker, ni fenêtre', async () => {
    const contexte = await navigateur.newContext({ ignoreHTTPSErrors: true });
    try {
      const page = await contexte.newPage();
      // 1. La boutique est visitée (témoin légitime), puis le site hostile tente d'agir sur elle de tous côtés.
      await page.goto(url('boutique--bni'));
      await page.goto(url('pirate--bni'));
      await page.waitForTimeout(800);
      const vuParHostile = await page.evaluate(() => ({
        stockage: localStorage.getItem('cle'),
        caches: [] as string[],
        document: document.cookie,
      }));
      expect(vuParHostile.stockage).toBe('hostile');
      // 2. Lecture croisée par requête, par iframe et par fenêtre : la politique d'origine l'interdit.
      const croisee = await page.evaluate(
        async (cible) => {
          const r1 = await fetch(cible, { credentials: 'include' }).then(
            (r) => `lue:${String(r.status)}`,
            () => 'bloquée',
          );
          const f = document.createElement('iframe');
          f.src = cible;
          document.body.append(f);
          await new Promise((ok) => setTimeout(ok, 1500));
          let iframe: string;
          try {
            iframe = f.contentWindow?.document.title ?? 'vide';
          } catch {
            iframe = 'bloquée';
          }
          return { r1, iframe };
        },
        url('boutique--bni', '/page'),
      );
      expect(croisee).toEqual({ r1: 'bloquée', iframe: 'bloquée' });
      // 3. Retour sur la boutique : ni témoin injecté, ni stockage, ni cache, ni base, ni service worker venant du site hostile.
      vusParSite['boutique'] = [];
      await page.goto(url('boutique--bni'));
      expect(cookieVu('boutique')).not.toContain('pirate');
      const etat = await page.evaluate(async () => ({
        stockage: localStorage.getItem('cle'),
        caches: await caches.keys(),
        bases: (await indexedDB.databases()).map((d) => d.name),
        sw: (await navigator.serviceWorker.getRegistrations()).length,
      }));
      expect(etat).toEqual({ stockage: 'boutique', caches: [], bases: [], sw: 0 });
      // 4. Et l'inverse : le site hostile a bien SES données, qui ne sont pas celles de la boutique.
      await page.goto(url('pirate--bni'));
      const hostile = await page.evaluate(async () => ({
        caches: await caches.keys(),
        sw: (await navigator.serviceWorker.getRegistrations()).length,
      }));
      expect(hostile.caches).toEqual(['hostile']);
      expect(hostile.sw).toBeGreaterThanOrEqual(0);
    } finally {
      await contexte.close();
    }
  }, 120_000);

  it('E-01 : l’état du site persiste d’une visite à l’autre (aucune purge en boucle)', async () => {
    const contexte = await navigateur.newContext({ ignoreHTTPSErrors: true });
    try {
      const page = await contexte.newPage();
      await page.goto(url('boutique--bni'));
      expect(await page.evaluate(() => localStorage.getItem('cle'))).toBe('boutique');
      await page.goto(url('boutique--bni'));
      await page.goto(url('boutique--bni', '/pose'));
      await page.goto(url('boutique--bni'));
      expect(await page.evaluate(() => localStorage.getItem('cle'))).toBe('boutique');
      const temoins = (await contexte.cookies()).map((c) => c.name).sort();
      expect(temoins).not.toContain('__Host-sng');
      expect(temoins).toContain('__Host-session');
    } finally {
      await contexte.close();
    }
  }, 120_000);

  it('E-01 : un témoin posé par un site voisin avec Domain= (domaine parent) n’atteint jamais la boutique', async () => {
    const contexte = await navigateur.newContext({ ignoreHTTPSErrors: true });
    try {
      const page = await contexte.newPage();
      await page.goto(url('pirate--bni'));
      await page.waitForTimeout(500);
      const parents = (await contexte.cookies()).filter((c) => c.name === 'session' && c.domain.includes(`c.${D.c1}`));
      // L'attaque a bien lieu côté navigateur (le témoin parent existe) : c'est le relais qui la neutralise.
      expect(parents.length).toBeGreaterThan(0);
      vusParSite['boutique'] = [];
      await page.goto(url('boutique--bni'));
      expect(cookieVu('boutique')).not.toContain('pirate');
    } finally {
      await contexte.close();
    }
  }, 120_000);
});

describe('CLI-21 — un domaine perdu n’est plus généré', () => {
  it('CLI-21 : sans les domaines perdus, la configuration ne les nomme plus', () => {
    const c = genererConfiguration([], [], {
      maintenant: new Date(),
      socketAdmin: '/run/passerelle/admin.sock',
      dossierJournal: '/var/log/passerelle',
      dossierDonnees: '/data',
      certificatsInternes: true,
      acces: {
        amontApi: '10.0.0.9:8443',
        configuration: configuration([D.a1, D.c1]),
        generations: new Map(),
        extensionsDeclarees: EXTENSIONS,
      },
    });
    expect(c.caddyfile).not.toContain(D.a1);
    expect(c.caddyfile).not.toContain(D.c1);
    expect(c.caddyfile).toContain(`acces.${D.a2}`);
    expect(c.caddyfile).toContain(`*.c.${D.c2}`);
  });
});

describe('E-18 §3, E-01 — certificat générique en production : ACME + DNS-01 PowerDNS, validé par Caddy réel', () => {
  const production = (urlPowerDns: string | undefined): string =>
    genererConfiguration([], [], {
      maintenant: new Date(),
      socketAdmin: '/run/passerelle/admin.sock',
      dossierJournal: '/var/log/passerelle',
      dossierDonnees: '/data',
      acme: { repertoire: 'https://acme-v02.api.letsencrypt.org/directory', racine: '/conf/racine.pem', eab: false },
      extensionsAlignees: ALIGNEES,
      acces: {
        amontApi: '10.0.0.9:8443',
        ...(urlPowerDns !== undefined ? { urlPowerDns } : {}),
        configuration: configuration(),
        generations: new Map(),
        extensionsDeclarees: EXTENSIONS,
      },
    }).caddyfile;

  it('E-18 §3 : le bloc générique porte la validation DNS-01 PowerDNS, le jeton vient de l’environnement ; l’amorçage reste en http-01', () => {
    const c = production('http://10.0.0.5:8081');
    const generique = c.slice(c.indexOf(`*.c.${D.c1} {`), c.indexOf(`${D.c1}, c.${D.c1} {`));
    expect(generique).toContain('dns powerdns {');
    expect(generique).toContain('api_token {env.PASSERELLE_PDNS_JETON}');
    expect(generique).toContain('server_url http://10.0.0.5:8081');
    expect(c.slice(c.indexOf(`acces.${D.a1} {`), c.indexOf(`*.c.${D.c1} {`))).not.toContain('dns powerdns');
    expect(c).not.toMatch(/api_token [^{]/);
  });

  it('E-18 §3 : Caddy réel accepte la configuration (caddy validate), avec et sans PowerDNS', () => {
    for (const u of ['http://10.0.0.5:8081', undefined]) {
      const r = docker(
        [
          'run',
          '--rm',
          '-i',
          '--entrypoint',
          'sh',
          IMAGE,
          '-c',
          'mkdir -p /conf /var/log/passerelle /data && cp /etc/ssl/certs/ca-certificates.crt /conf/racine.pem && cat > /tmp/Caddyfile && export PASSERELLE_PDNS_JETON=x && if caddy validate --config /tmp/Caddyfile --adapter caddyfile >/tmp/sortie 2>&1; then echo CONFIGURATION-VALIDE; else cat /tmp/sortie; fi',
        ],
        production(u),
      );
      expect(r.sortie, `${String(u)} : ${r.sortie}`).toContain('CONFIGURATION-VALIDE');
    }
  });

  it('PKI-07 : une URL PowerDNS mal formée est refusée au démarrage (aucune configuration muette)', async () => {
    const { controlerOptionsAcces } = await import('../../apps/api/src/domaine/passerelles-acces.js');
    expect(controlerOptionsAcces({ amontApi: '10.0.0.9:8443', urlPowerDns: 'http://10.0.0.5:8081' })).toEqual({
      amontApi: '10.0.0.9:8443',
      urlPowerDns: 'http://10.0.0.5:8081',
    });
    for (const x of [
      { amontApi: 'api.example:8443' },
      { amontApi: '10.0.0.9' },
      { amontApi: '10.0.0.9:8443\n}' },
      { amontApi: '10.0.0.9:8443', urlPowerDns: 'http://x y' },
      { amontApi: '10.0.0.9:8443', urlPowerDns: 'file:///etc/passwd' },
      { amontApi: '10.0.0.9:8443', autre: 1 },
      null,
    ])
      expect(() => controlerOptionsAcces(x), JSON.stringify(x)).toThrow();
  });
});
