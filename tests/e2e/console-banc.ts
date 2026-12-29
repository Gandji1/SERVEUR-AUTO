/**
 * Banc des écrans de la console (A4) : le panneau de PRODUCTION construit par Vite, servi par un frontal de même origine
 * que l'API RÉELLE (Fastify, PostgreSQL et Valkey réels), piloté par Chromium. Keycloak est injoignable ici : le frontal
 * pose le jeton d'un compte réel du plan de contrôle (ES256 signé par une clé d'essai, vérifié par VerificateurOidc) à la
 * place du témoin de session — l'API applique donc ses vraies gardes et sa table des droits. Tout hôte autre que
 * l'origine est refusé par le navigateur et consigné : la preuve « aucun appel externe » (APP-18).
 */
import { execFileSync } from 'node:child_process';
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import type { Executant } from '../../apps/api/src/domaine/taches.js';
import { demarrerExecutant } from '../../apps/api/src/principal.js';
import { banc, requete, type Banc } from '../integration/api-base.js';

const ISS = 'https://id.essai/realms/plateforme';
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const TYPES: Readonly<Record<string, string>> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const WEB = new URL('../../apps/web', import.meta.url).pathname;

/** Cinq comptes réels ; `super_administrateur_bis` est un second super-administrateur (approbation distincte, EXP-06). */
export type RoleEssai = 'super_administrateur' | 'super_administrateur_bis' | 'operateur' | 'support' | 'auditeur';

export interface DoubleApi {
  /** Renvoie une réponse pour remplacer l'API réelle (route non fusionnée) ; undefined : l'API réelle répond. */
  (methode: string, url: string, corps: string): { statut: number; corps: unknown } | undefined;
}

export interface Console {
  readonly b: Banc;
  readonly origine: string;
  readonly navigateur: Browser;
  /** Hôtes externes demandés par le navigateur (refusés) : doit rester vide. */
  readonly externes: string[];
  /** Requêtes vers un hôte tiers ADMIS par le test (stockage de la plateforme : URL présignée) : méthode, hôte, chemin, en-têtes. */
  readonly tiers: { methode: string; hote: string; chemin: string; entetes: Record<string, string> }[];
  /** Admet un hôte tiers : les requêtes qui lui vont sont consignées dans `tiers` et traitées par `traiter`. */
  admettreHote(
    hote: string,
    traiter: (r: { methode: string; chemin: string; corps: Buffer | null }) => { statut: number },
  ): void;
  /** Requêtes relayées vers l'API : méthode et chemin. */
  readonly appels: string[];
  /** Pannes provoquées : session expirée, ou erreur 500 sur les chemins qui correspondent. */
  readonly pannes: { expiree: boolean; erreur500: RegExp | undefined };
  /** Remplacement d'une route non livrée par l'API (écran de facturation) : à renseigner par le test. */
  double: DoubleApi | undefined;
  jeton(role: RoleEssai): string;
  /** Ouvre la console avec le compte du rôle ; `hash` : « #/domaines ». */
  ouvrir(role: RoleEssai, hash: string, chemin?: string): Promise<Page>;
  /** Appel direct de l'API réelle avec le compte d'un rôle (préparation des données d'un essai). */
  api(
    role: RoleEssai,
    methode: 'GET' | 'POST',
    url: string,
    corps?: unknown,
  ): Promise<{ statut: number; corps: Record<string, unknown> }>;
  fermer(): Promise<void>;
}

export async function demarrerConsole(
  nomDist: string,
  options: { executants?: Readonly<Record<string, Executant>>; config?: Record<string, unknown> } = {},
): Promise<Console> {
  const dist = new URL(`../../build/dist/${nomDist}`, import.meta.url).pathname;
  // Plusieurs fichiers construisent en parallèle (chacun dans son dossier) : un conflit passager de fichiers temporaires de Vite
  // se rejoue au lieu de faire échouer l'essai ; une vraie erreur de construction échoue après les reprises.
  for (let essai = 1; ; essai++) {
    try {
      execFileSync('npx', ['--no-install', 'vite', 'build', '--outDir', dist, '--emptyOutDir', '--logLevel', 'error'], {
        cwd: WEB,
        stdio: 'pipe',
        env: { ...process.env, NODE_ENV: 'production' },
      });
      break;
    } catch (e) {
      if (essai >= 4) throw e;
      await new Promise((ok) => setTimeout(ok, 500 + Math.random() * 2500));
    }
  }
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const oidc = new VerificateurOidc([{ issuer: ISS, realm: 'plateforme', audience: 'souverain-api' }], Date.now, () =>
    Promise.resolve({ keys: [{ ...ec.publicKey.export({ format: 'jwk' }), kid: 'e1', use: 'sig' }] }),
  );
  const b = await banc({ config: { oidc, ...(options.config ?? {}) } });
  const sfx = randomBytes(3).toString('hex');
  const sujets: Record<RoleEssai, string> = {
    super_administrateur: `sa-${sfx}`,
    super_administrateur_bis: `sb-${sfx}`,
    operateur: `op-${sfx}`,
    support: `sup-${sfx}`,
    auditeur: `aud-${sfx}`,
  };
  for (const [role, sujet] of Object.entries(sujets))
    await transaction(b.pool, async (c) => {
      const u = await c.query<{ id: string }>(
        "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
        [sujet],
      );
      const id = u.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: id,
        version: 1,
        type: 'utilisateur.cree',
        donnees: {},
        correlation: 'essai',
      });
      await c.query('INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, $2)', [
        id,
        role === 'super_administrateur_bis' ? 'super_administrateur' : role,
      ]);
    });
  const jeton = (role: RoleEssai): string => {
    const maintenant = Math.floor(Date.now() / 1000);
    const t = `${enc({ alg: 'ES256', kid: 'e1', typ: 'JWT' })}.${enc({
      iss: ISS,
      sub: sujets[role],
      aud: 'souverain-api',
      iat: maintenant,
      exp: maintenant + 240,
    })}`;
    return `${t}.${createSign('SHA256').update(t).sign({ key: ec.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  };
  const arreterExecutant = demarrerExecutant(b.pool, options.executants ?? {}, () => undefined, 100);
  const externes: string[] = [];
  const tiers: Console['tiers'] = [];
  const hotesTiers = new Map<string, Parameters<Console['admettreHote']>[1]>();
  const appels: string[] = [];
  const pannes: Console['pannes'] = { expiree: false, erreur500: undefined };
  const etat: { double: DoubleApi | undefined } = { double: undefined };
  const corpsDe = (req: IncomingMessage): Promise<Buffer> =>
    new Promise((ok, ko) => {
      const morceaux: Buffer[] = [];
      req.on('data', (m: Buffer) => morceaux.push(m));
      req.on('end', () => {
        ok(Buffer.concat(morceaux));
      });
      req.on('error', ko);
    });
  const frontal: Server = createServer((req, res) => {
    void (async () => {
      const url = req.url ?? '/';
      if (url.startsWith('/api/')) {
        const corps = await corpsDe(req);
        const methode = req.method ?? 'GET';
        appels.push(`${methode} ${url}`);
        const json = (statut: number, c: unknown): void => {
          res.writeHead(statut, { 'content-type': 'application/json' }).end(JSON.stringify(c));
        };
        if (pannes.expiree && !url.startsWith('/api/v1/connexion')) {
          json(401, { type: 'about:blank', title: 'Session expirée', status: 401, code: 'UNAUTHENTICATED' });
          return;
        }
        if (pannes.erreur500?.test(url) === true) {
          json(500, { type: 'about:blank', title: 'Erreur interne', status: 500, code: 'INTERNAL' });
          return;
        }
        const double = etat.double?.(methode, url, corps.toString('utf8'));
        if (double !== undefined) {
          if (typeof double.corps === 'string')
            return void res.writeHead(double.statut, { 'content-type': 'text/csv' }).end(double.corps);
          json(double.statut, double.corps);
          return;
        }
        const entetes: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers))
          if (typeof v === 'string' && !['host', 'connection', 'content-length', 'cookie'].includes(k)) entetes[k] = v;
        // Le « témoin de session » d'essai porte le rôle ; un jeton déjà présent (portail locataire) est conservé.
        const role = /essai-role=([a-z_]+)/.exec(req.headers.cookie ?? '')?.[1] as RoleEssai | undefined;
        if (entetes['authorization'] === undefined && role !== undefined)
          entetes['authorization'] = `Bearer ${jeton(role)}`;
        const r = await b.serveur.app
          .getHttpAdapter()
          .getInstance()
          .inject({
            method: methode as 'GET' | 'POST',
            url,
            headers: entetes,
            ...(corps.length > 0 ? { payload: corps } : {}),
          });
        const sortie: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(r.headers))
          if (v !== undefined && !['content-length', 'connection', 'transfer-encoding'].includes(k))
            sortie[k] = Array.isArray(v) ? v : String(v);
        if (r.statusCode >= 400) appels.push(`  -> ${String(r.statusCode)} ${r.body.slice(0, 160)}`);
        res.writeHead(r.statusCode, sortie).end(r.rawPayload);
        return;
      }
      const chemin = normalize(join(dist, url.split('?')[0]?.replace(/\/$/, '/index.html') ?? '/index.html'));
      if (!chemin.startsWith(dist)) return void res.writeHead(403).end();
      try {
        res
          .writeHead(200, { 'content-type': TYPES[extname(chemin)] ?? 'application/octet-stream' })
          .end(readFileSync(chemin));
      } catch {
        res.writeHead(404).end();
      }
    })();
  });
  await new Promise<void>((ok) =>
    frontal.listen(0, '127.0.0.1', () => {
      ok();
    }),
  );
  const origine = `http://localhost:${String((frontal.address() as AddressInfo).port)}`;
  const navigateur = await chromium.launch({ args: ['--no-proxy-server'] });
  const pages: Page[] = [];
  return {
    b,
    origine,
    navigateur,
    externes,
    tiers,
    admettreHote(hote, traiter) {
      hotesTiers.set(hote, traiter);
    },
    appels,
    pannes,
    get double() {
      return etat.double;
    },
    set double(d) {
      etat.double = d;
    },
    jeton,
    async api(role, methode, url, corps) {
      await b.viderDebit();
      const r = await requete(b.serveur, methode, url, {
        jeton: jeton(role),
        ...(corps !== undefined ? { corps } : {}),
      });
      return { statut: r.statut, corps: r.corps };
    },
    async ouvrir(role, hash, chemin = '/') {
      await b.viderDebit();
      const contexte = await navigateur.newContext({ locale: 'fr-FR' });
      await contexte.addCookies([{ name: 'essai-role', value: role, url: origine }]);
      const hotesAutorises = new URL(origine).host;
      await contexte.route('**/*', (route) => {
        const u = new URL(route.request().url());
        if (u.host === hotesAutorises || u.protocol === 'data:' || u.protocol === 'blob:') return route.continue();
        const traiter = hotesTiers.get(u.host);
        if (traiter !== undefined) {
          const req = route.request();
          tiers.push({ methode: req.method(), hote: u.host, chemin: u.pathname, entetes: req.headers() });
          const cors = {
            'access-control-allow-origin': origine,
            'access-control-allow-methods': 'PUT, OPTIONS',
            'access-control-allow-headers': 'content-type',
          };
          if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
          const r = traiter({ methode: req.method(), chemin: u.pathname, corps: req.postDataBuffer() });
          return route.fulfill({ status: r.statut, headers: cors, body: '' });
        }
        externes.push(u.host);
        return route.abort();
      });
      const page = await contexte.newPage();
      pages.push(page);
      await page.goto(`${origine}${chemin}${hash}`);
      return page;
    },
    async fermer() {
      await navigateur.close();
      await arreterExecutant();
      frontal.close();
      await b.fermer();
    },
  };
}
