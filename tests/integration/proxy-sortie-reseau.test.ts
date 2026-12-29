/**
 * T5-01 — proxy de sortie sur un RÉSEAU RÉEL (SVC-11, APP-12, SVC-12) : Squid (ADR-49) réel dans un conteneur, deux
 * « services » sur un réseau Docker interne SANS route vers l'extérieur, un serveur « extérieur » sur un autre réseau,
 * PostgreSQL réel. Prouvé ici : sans le proxy, rien ne sort ; par le proxy, seul ce qui est déclaré ET approuvé passe ;
 * un domaine non autorisé est refusé ET journalisé ; un domaine déclaré qui résout vers l'interne est refusé ; un quota
 * épuisé ferme la destination ; une révocation ferme la sortie ; la panne brutale d'un service est sans effet sur
 * l'autre. NON VÉRIFIÉ ici : l'Internet réel, TLS (CONNECT sur 443), les politiques réseau de la grappe (voir
 * tests/grappe/proxy-sortie.test.ts) et le comportement de Squid avec IPv6 activé.
 * Ressources Docker préfixées « h33- », retirées à la fin. Images : mirror.gcr.io (Docker Hub est saturé).
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adressesInternesParDefaut } from '../../apps/api/src/domaine/config-proxy-sortie.js';
import { tourProxySortie, type PorteProxy } from '../../apps/api/src/domaine/proxy-sortie.js';
import {
  desactiverService,
  enregistrerEssais,
  enregistrerService,
  activerService,
  essaisRequis,
  CATALOGUE_SERVICES,
} from '../../apps/api/src/domaine/services-transverses.js';
import {
  deciderRegle,
  listerJournalSortie,
  listerRegles,
  synchroniserDemandes,
} from '../../apps/api/src/domaine/sorties.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { proxyParFichiers } from '../../apps/api/src/infra/proxy-sortie-fichiers.js';
import { baseDeTest } from './base.js';
import { creerApplicationEssai, type ApplicationEssai } from './services-banc.js';

const SQUID = 'mirror.gcr.io/ubuntu/squid:latest';
const PYTHON = 'mirror.gcr.io/library/python:3.13-slim';
const P = 'h33-sortie';
const RES_INT = `${P}-int`;
const RES_EXT = `${P}-ext`;
const SOUS_RESEAU_EXT = '198.51.100.0/24';
const X = { auteur: 'oidc:operateur-essai', correlation: 'essai-reseau' };
const PAIEMENT = 'api.paiement.test';
const FICHIERS = 'files.exemple.test';
const WEBHOOK = 'hooks.exemple.test';
const NON_AUTORISE = 'evil.exemple.test';

const docker = (args: string[], o: { timeout?: number; ok?: boolean } = {}): string => {
  try {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      timeout: o.timeout ?? 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    if (o.ok === true) return '';
    throw e;
  }
};

const SCRIPT_CLIENT = `
import json, sys, urllib.request
proxy, url = sys.argv[1], sys.argv[2]
h = urllib.request.ProxyHandler({'http': proxy}) if proxy else urllib.request.ProxyHandler({})
o = urllib.request.build_opener(h)
try:
    r = o.open(url, timeout=6)
    print(json.dumps({'statut': r.status, 'corps': r.read(200).decode()}))
except urllib.error.HTTPError as e:
    print(json.dumps({'statut': e.code, 'corps': ''}))
except Exception as e:
    print(json.dumps({'erreur': type(e).__name__ + ': ' + str(e)[:120]}))
`;
const SCRIPT_SERVEUR = `
from http.server import BaseHTTPRequestHandler, HTTPServer
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        b = ('externe-ok ' + (self.headers.get('Host') or '')).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass
HTTPServer(('0.0.0.0', 80), H).serve_forever()
`;

interface Reponse {
  statut?: number;
  corps?: string;
  erreur?: string;
}
/** Requête HTTP faite DEPUIS le conteneur d'un service, par son port du proxy (ou sans proxy). */
function depuis(service: string, portProxy: number | null, url: string): Reponse {
  const proxy = portProxy === null ? '' : `http://proxy-sortie:${String(portProxy)}`;
  const s = docker(['exec', service, 'python', '-c', SCRIPT_CLIENT, proxy, url], { timeout: 30_000 });
  return JSON.parse(s.trim()) as Reponse;
}

let base: Awaited<ReturnType<typeof baseDeTest>>;
let dossier: string;
let proxy: PorteProxy;
let permissif = true;
let proxyDemarre = false;
const rechargements: number[] = [];

const optionsProxy = () => ({
  adressesRefusees: permissif
    ? adressesInternesParDefaut().filter((a) => !a.startsWith('198.51.100.'))
    : adressesInternesParDefaut(),
});
const tour = () => tourProxySortie({ pool: base.pool, proxy, options: optionsProxy() });
const regle = async (a: ApplicationEssai, hote: string) =>
  (await listerRegles(base.pool, { applicationId: a.id, limite: 50 })).find(
    (r) => r.hote === hote && ['DEMANDEE', 'APPROUVEE'].includes(r.etat),
  );
const approuver = async (a: ApplicationEssai, hote: string, p = {}) => {
  const r = await regle(a, hote);
  return transaction(base.pool, (c) => deciderRegle(c, X, r?.id ?? '', 'approuver', p));
};
const portDe = async (a: ApplicationEssai): Promise<number> =>
  ((await regle(a, PAIEMENT)) ?? (await regle(a, WEBHOOK)))?.portProxy ?? 0;

let appA: ApplicationEssai;
let appB: ApplicationEssai;
let portA = 0;
let portB = 0;

beforeAll(async () => {
  base = await baseDeTest();
  dossier = mkdtempSync(join(tmpdir(), 'h33-proxy-'));
  for (const d of ['conf', 'log']) mkdirSync(join(dossier, d));
  for (const d of ['conf', 'log']) chmodSync(join(dossier, d), 0o777);
  const fichiers = proxyParFichiers({
    configuration: join(dossier, 'conf/squid.conf'),
    journal: join(dossier, 'log/souverain.log'),
    pid: join(dossier, 'inutilise.pid'),
    decalage: join(dossier, 'decalage.json'),
    instance: 'h33',
  });
  proxy = {
    ...fichiers,
    ecrireConfiguration: async (t) => {
      const c = await fichiers.ecrireConfiguration(t);
      if (c) chmodSync(join(dossier, 'conf/squid.conf'), 0o644);
      return c;
    },
    recharger: () => {
      rechargements.push(Date.now());
      if (proxyDemarre) docker(['exec', `${P}-squid`, 'squid', '-k', 'reconfigure', '-f', '/etc/squid-gen/squid.conf']);
      return Promise.resolve();
    },
  };
  // Réseaux : l'interne n'a AUCUNE route vers l'extérieur ; l'« extérieur » héberge le serveur et le proxy.
  docker(['network', 'create', '--internal', RES_INT]);
  docker(['network', 'create', '--subnet', SOUS_RESEAU_EXT, RES_EXT]);
  docker([
    'run',
    '-d',
    '--name',
    `${P}-serveur`,
    '--network',
    RES_EXT,
    ...[PAIEMENT, FICHIERS, WEBHOOK, NON_AUTORISE].flatMap((n) => ['--network-alias', n]),
    PYTHON,
    'python',
    '-c',
    SCRIPT_SERVEUR,
  ]);
  for (const s of ['a', 'b'])
    docker(['run', '-d', '--name', `${P}-svc-${s}`, '--network', RES_INT, PYTHON, 'sleep', '3600']);
  // Deux services : A déclare deux destinations, B une ; C déclare une destination qu'aucun opérateur n'approuve.
  appA = await creerApplicationEssai(base.proprietaire, {
    sorties: [
      { host: PAIEMENT, port: 80 },
      { host: FICHIERS, port: 80 },
    ],
  });
  appB = await creerApplicationEssai(base.proprietaire, { sorties: [{ host: WEBHOOK, port: 80 }] });
  await creerApplicationEssai(base.proprietaire, { sorties: [{ host: NON_AUTORISE, port: 80 }] });
  await transaction(base.pool, (c) => synchroniserDemandes(c, X));
  await approuver(appA, PAIEMENT);
  await approuver(appA, FICHIERS);
  await approuver(appB, WEBHOOK);
  portA = await portDe(appA);
  portB = await portDe(appB);
  await tour();
  docker([
    'run',
    '-d',
    '--name',
    `${P}-squid`,
    '--network',
    RES_EXT,
    '-v',
    `${join(dossier, 'conf')}:/etc/squid-gen:ro`,
    '-v',
    `${join(dossier, 'log')}:/var/log/squid`,
    SQUID,
    '-f',
    '/etc/squid-gen/squid.conf',
    '-NYC',
  ]);
  docker(['network', 'connect', '--alias', 'proxy-sortie', RES_INT, `${P}-squid`]);
  proxyDemarre = true;
  for (let i = 0; i < 60; i++) {
    if (docker(['logs', `${P}-squid`], { ok: true }).includes('Accepting HTTP Socket connections')) break;
    await new Promise((ok) => setTimeout(ok, 500));
  }
}, 240_000);

afterAll(async () => {
  for (const n of ['squid', 'svc-a', 'svc-b', 'serveur']) docker(['rm', '-f', `${P}-${n}`], { ok: true });
  for (const r of [RES_INT, RES_EXT]) docker(['network', 'rm', r], { ok: true });
  if (dossier !== undefined) rmSync(dossier, { recursive: true, force: true });
  await base.fermer();
});

describe('SVC-11, APP-12 — sans le proxy rien ne sort ; par le proxy, seul ce qui est déclaré et approuvé passe', () => {
  it('SVC-11 : la configuration générée est acceptée par Squid (squid -k parse)', () => {
    const r = docker(['exec', `${P}-squid`, 'squid', '-k', 'parse', '-f', '/etc/squid-gen/squid.conf'], { ok: true });
    const conf = readFileSync(join(dossier, 'conf/squid.conf'), 'utf8');
    expect(conf).toContain(`http_port ${String(portA)} name=a${String(portA)}`);
    expect(r).not.toMatch(/FATAL|ERROR: /);
  });

  it('APP-12 : sans le proxy, un service du réseau fermé ne joint ni le serveur extérieur ni Internet (réseau réel)', () => {
    const ip = docker([
      'inspect',
      '-f',
      `{{(index .NetworkSettings.Networks "${RES_EXT}").IPAddress}}`,
      `${P}-serveur`,
    ]).trim();
    expect(ip).toMatch(/^198\.51\.100\./);
    for (const url of [`http://${ip}/`, `http://${PAIEMENT}/`, 'http://1.1.1.1/'])
      expect(depuis(`${P}-svc-a`, null, url), url).toMatchObject({ erreur: expect.any(String) as string });
  });

  it('SVC-11 : par son port du proxy, un service joint la destination déclarée et approuvée — et elle seule', () => {
    expect(depuis(`${P}-svc-a`, portA, `http://${PAIEMENT}/chemin?jeton=abcdefghijklmnop`)).toEqual({
      statut: 200,
      corps: `externe-ok ${PAIEMENT}`,
    });
    expect(depuis(`${P}-svc-a`, portA, `http://${FICHIERS}/`).statut).toBe(200);
    expect(depuis(`${P}-svc-b`, portB, `http://${WEBHOOK}/`).statut).toBe(200);
  });

  it('SVC-11 : un domaine non déclaré, un domaine déclaré par un autre service, un domaine déclaré mais non approuvé : refusés (403)', () => {
    expect(depuis(`${P}-svc-a`, portA, `http://${NON_AUTORISE}/`).statut).toBe(403);
    expect(depuis(`${P}-svc-a`, portA, `http://${WEBHOOK}/`).statut).toBe(403);
    expect(depuis(`${P}-svc-b`, portB, `http://${PAIEMENT}/`).statut).toBe(403);
    // Un port sans règle n'écoute pas : rien à joindre.
    expect(depuis(`${P}-svc-a`, 3999, `http://${PAIEMENT}/`)).toMatchObject({ erreur: expect.any(String) as string });
    // Le port d'un service ne vaut que pour son port de destination déclaré (80), pas pour un autre.
    expect(depuis(`${P}-svc-a`, portA, `http://${PAIEMENT}:8080/`).statut).toBe(403);
  });

  it('SVC-11 : tout sortant est journalisé en base — autorisé (avec volume) comme refusé (avec motif) — sans chemin ni jeton', async () => {
    const t = await tour();
    expect(t.journal).toBeGreaterThanOrEqual(6);
    const j = await listerJournalSortie(base.pool, { limite: 200 });
    const de = (a: ApplicationEssai) => j.filter((e) => e.applicationId === a.id);
    const ok = de(appA).find((e) => e.decision === 'AUTORISEE' && e.hote === PAIEMENT);
    expect(ok).toMatchObject({ port: 80, methode: 'GET' });
    expect((ok?.octetsRecus ?? 0) + (ok?.octetsEnvoyes ?? 0)).toBeGreaterThan(0);
    const refus = de(appA).filter((e) => e.decision === 'REFUSEE');
    expect(refus.map((e) => [e.hote, e.motif]).sort()).toEqual(
      expect.arrayContaining([
        [NON_AUTORISE, 'NON_AUTORISEE'],
        [WEBHOOK, 'NON_AUTORISEE'],
        [PAIEMENT, 'NON_AUTORISEE'],
      ]),
    );
    expect(de(appB).some((e) => e.decision === 'REFUSEE' && e.hote === PAIEMENT)).toBe(true);
    const tout = await base.proprietaire.query<{ t: string }>('SELECT row_to_json(j)::text AS t FROM journal_sortie j');
    expect(tout.rows.map((r) => r.t).join('')).not.toMatch(/chemin|abcdefghijklmnop|jeton/);
    // Rejouer le tour n'inscrit rien de plus (INV-07).
    expect((await tour()).journal).toBe(0);
  });

  it('SVC-11 : un domaine déclaré et approuvé qui RÉSOUT vers une adresse interne est refusé et journalisé (ADRESSE_INTERNE)', async () => {
    permissif = false;
    const t = await tour();
    expect(t.rechargee).toBe(true);
    expect(depuis(`${P}-svc-a`, portA, `http://${PAIEMENT}/`).statut).toBe(403);
    await tour();
    const j = await listerJournalSortie(base.pool, { applicationId: appA.id, decision: 'REFUSEE', limite: 5 });
    expect(j[0]).toMatchObject({ hote: PAIEMENT, motif: 'ADRESSE_INTERNE' });
    permissif = true;
    expect((await tour()).rechargee).toBe(true);
    expect(depuis(`${P}-svc-a`, portA, `http://${PAIEMENT}/`).statut).toBe(200);
  });
});

describe('SVC-11, SVC-12 — quotas, révocation, panne d’un service', () => {
  it('SVC-11 : quota de requêtes épuisé → la destination se ferme (403 QUOTA, journalisé) ; les autres destinations du service restent ouvertes', async () => {
    await tour();
    const n = await base.proprietaire.query<{ n: string }>(
      "SELECT count(*) AS n FROM journal_sortie WHERE application_id = $1 AND hote = $2 AND decision = 'AUTORISEE'",
      [appA.id, PAIEMENT],
    );
    const quota = Number(n.rows[0]?.n) + 1;
    await base.proprietaire.query(
      "UPDATE regles_sortie SET quota_requetes_heure = $2 WHERE application_id = $1 AND hote = $3 AND etat = 'APPROUVEE'",
      [appA.id, quota, PAIEMENT],
    );
    expect(depuis(`${P}-svc-a`, portA, `http://${PAIEMENT}/`).statut).toBe(200);
    const t = await tour();
    expect(t.epuisees).toBeGreaterThanOrEqual(1);
    expect(t.rechargee).toBe(true);
    expect(depuis(`${P}-svc-a`, portA, `http://${PAIEMENT}/`).statut).toBe(403);
    expect(depuis(`${P}-svc-a`, portA, `http://${FICHIERS}/`).statut).toBe(200);
    await tour();
    const j = await listerJournalSortie(base.pool, { applicationId: appA.id, decision: 'REFUSEE', limite: 3 });
    expect(j.find((e) => e.hote === PAIEMENT)).toMatchObject({ motif: 'QUOTA' });
  });

  it('SVC-11 : une révocation par un opérateur ferme la sortie au tour suivant ; sans règle restante, le port n’écoute plus', async () => {
    const r = await regle(appA, FICHIERS);
    await transaction(base.pool, (c) => deciderRegle(c, X, r?.id ?? '', 'revoquer', { motif: 'fin du contrat' }));
    await tour();
    // Il ne reste que la règle au quota épuisé : le service n'a plus aucun port.
    expect(depuis(`${P}-svc-a`, portA, `http://${FICHIERS}/`)).toMatchObject({ erreur: expect.any(String) as string });
    expect(readFileSync(join(dossier, 'conf/squid.conf'), 'utf8')).not.toContain(`http_port ${String(portA)} `);
  });

  it('SVC-12, SVC-13 : la panne brutale d’un service est sans effet sur l’autre ni sur le proxy ; sa désactivation ne change pas la sortie de l’autre', async () => {
    const avant = readFileSync(join(dossier, 'conf/squid.conf'), 'utf8')
      .split('\n')
      .filter((l) => l.includes(String(portB)));
    // Les deux sont des services de l'écosystème, activés après essais réussis (SVC-13).
    const ctx = {
      region: (await base.pool.query<{ region: string }>('SELECT region_locale() AS region')).rows[0]?.region ?? '',
      cycle: { activer: () => Promise.resolve(), desactiver: () => Promise.resolve() },
    };
    for (const [code, a] of [
      ['appels', appA],
      ['notifications', appB],
    ] as const) {
      const d = CATALOGUE_SERVICES.find((s) => s.code === code);
      await transaction(base.pool, async (c) => {
        await enregistrerService(c, X, ctx, { code, region: ctx.region, applicationId: a.id });
        await enregistrerEssais(c, X, ctx, {
          code,
          region: ctx.region,
          rapport: {
            resultat: 'REUSSI',
            couverts: essaisRequis(d as never),
            reference: 'essai-reseau',
            empreinte: 'a'.repeat(64),
          },
        });
        await activerService(c, X, ctx, { code, region: ctx.region });
      });
    }
    docker(['kill', `${P}-svc-a`]);
    expect(depuis(`${P}-svc-b`, portB, `http://${WEBHOOK}/`).statut).toBe(200);
    await transaction(base.pool, (c) => desactiverService(c, X, ctx, { code: 'appels', region: ctx.region }));
    const t = await tour();
    expect(t.rechargee).toBe(false);
    expect(depuis(`${P}-svc-b`, portB, `http://${WEBHOOK}/`).statut).toBe(200);
    expect(
      readFileSync(join(dossier, 'conf/squid.conf'), 'utf8')
        .split('\n')
        .filter((l) => l.includes(String(portB))),
    ).toEqual(avant);
    expect(docker(['inspect', '-f', '{{.State.Running}}', `${P}-squid`]).trim()).toBe('true');
  });
});
