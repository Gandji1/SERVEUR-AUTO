/**
 * T0-07 — prototype « origines N0 » (erratum E-01, S1), en navigateur réel (Chromium de Playwright).
 * Critère de réussite écrit avant l'essai : en mode « origine », un site hostile ne peut ni injecter un témoin
 * dans la boutique, ni lire ses réponses, ni ses données locales. Critère témoin : le schéma par chemin du TDR et
 * le relais sans réécriture laissent passer l'injection. Critère d'abandon : injection réussie malgré la
 * réécriture « __Host- » → ADR de remplacement.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  demarrerRelais,
  filtrerCookie,
  reecrireSetCookie,
  type Mode,
  type Route,
} from '../../lab/prototypes/n0/relais.js';

const DOMAINE = 'c.contenus.localhost';
let navigateur: Browser;
let tls: { key: string; cert: string };
const dossier = mkdtempSync(join(tmpdir(), 'n0-'));
const recus: string[] = [];
let amontBoutique: Server;
let amontHostile: Server;

const PAGE_HOSTILE = `<!doctype html><script>
  // Attaque 1 : témoin posé sur le domaine parent (cookie tossing), possible sans inscription PSL.
  document.cookie = 'session=pirate; Domain=${DOMAINE}; Path=/; Secure';
  document.cookie = 'session=pirate; Path=/';
  window.__lu = localStorage.getItem('cle');
  localStorage.setItem('cle', 'hostile');
</script>`;

function demarrerAmont(
  page: (cookie: string | undefined) => { setCookie?: string | undefined; corps: string },
): Promise<Server> {
  const s = createServer((req, res) => {
    recus.push(req.headers.cookie ?? '');
    const r = page(req.headers.cookie);
    res.writeHead(200, {
      'content-type': 'text/html',
      ...(r.setCookie ? { 'set-cookie': r.setCookie } : {}),
      'service-worker-allowed': '/',
    });
    res.end(r.corps);
  });
  return new Promise((ok) =>
    s.listen(0, '127.0.0.1', () => {
      ok(s);
    }),
  );
}

beforeAll(async () => {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=essai',
      '-addext',
      `subjectAltName=DNS:*.${DOMAINE},DNS:acces.contenus.localhost`,
      '-keyout',
      join(dossier, 'cle.pem'),
      '-out',
      join(dossier, 'cert.pem'),
    ],
    { stdio: 'ignore' },
  );
  tls = { key: readFileSync(join(dossier, 'cle.pem'), 'utf8'), cert: readFileSync(join(dossier, 'cert.pem'), 'utf8') };
  amontBoutique = await demarrerAmont((cookie) => ({
    setCookie: cookie?.includes('session=') ? undefined : 'session=client-legitime; HttpOnly; SameSite=Lax',
    corps: '<!doctype html><script>localStorage.setItem("cle", "boutique")</script>boutique',
  }));
  amontHostile = await demarrerAmont(() => ({ corps: PAGE_HOSTILE }));
  navigateur = await chromium.launch({ args: ['--no-proxy-server'] });
}, 60_000);

afterAll(async () => {
  await navigateur.close();
  amontBoutique.close();
  amontHostile.close();
  rmSync(dossier, { recursive: true, force: true });
});

async function scenario(
  mode: Mode,
  port: number,
): Promise<{ recusParBoutique: string[]; lectureCroisee: string; stockageLuParHostile: string | null }> {
  const routes = new Map<string, Route>([
    ['boutique--bni', { nom: 'boutique.bni', amont: (amontBoutique.address() as AddressInfo).port }],
    ['pirate--bni', { nom: 'pirate.bni', amont: (amontHostile.address() as AddressInfo).port }],
  ]);
  const relais = await demarrerRelais(mode, routes, tls, port);
  const url = (n: string): string =>
    mode === 'chemin'
      ? `https://acces.contenus.localhost:${String(port)}/ouvrir/${n}/`
      : `https://${n}.${DOMAINE}:${String(port)}/`;
  const contexte = await navigateur.newContext({ ignoreHTTPSErrors: true });
  const page = await contexte.newPage();
  try {
    recus.length = 0;
    await page.goto(url('boutique--bni'));
    await page.goto(url('pirate--bni'));
    const stockageLuParHostile = await page.evaluate(() => (window as unknown as { __lu: string | null }).__lu);
    const lectureCroisee = await page.evaluate(async (cible) => {
      try {
        const r = await fetch(cible, { credentials: 'include' });
        return `lue:${(await r.text()).slice(0, 8)}`;
      } catch {
        return 'bloquée';
      }
    }, url('boutique--bni'));
    recus.length = 0;
    await page.goto(url('boutique--bni'));
    return { recusParBoutique: [...recus], lectureCroisee, stockageLuParHostile };
  } finally {
    await contexte.close();
    relais.close();
  }
}

describe('CLI-18 et INV-09 — isolement des origines au niveau N0 (E-01)', () => {
  it('CLI-18 : une origine par site — aucun témoin injecté, aucune lecture croisée, stockage séparé', async () => {
    const r = await scenario('origine', 18443);
    expect(r.recusParBoutique.join(' ')).toContain('session=client-legitime');
    expect(r.recusParBoutique.join(' ')).not.toContain('pirate');
    expect(r.lectureCroisee).toBe('bloquée');
    expect(r.stockageLuParHostile).toBeNull();
  }, 60_000);

  it('E-01 (témoin) : le schéma par chemin du TDR laisse le site hostile écraser la session et le stockage', async () => {
    const r = await scenario('chemin', 18444);
    expect(r.recusParBoutique.join(' ')).toContain('session=pirate');
    expect(r.stockageLuParHostile).toBe('boutique');
  }, 60_000);

  it('E-01 (témoin) : sans réécriture « __Host- », l’injection par le domaine parent réussit', async () => {
    const r = await scenario('sans-reecriture', 18445);
    expect(r.recusParBoutique.join(' ')).toContain('session=pirate');
  }, 60_000);
});

describe('E-01 — règles de réécriture du relais', () => {
  it('Set-Cookie devient hôte seul, Secure, Path=/ ; Domain et Path amont retirés', () => {
    expect(reecrireSetCookie('s=1; Domain=c.contenus.test; Path=/admin; HttpOnly')).toBe(
      '__Host-s=1; Path=/; Secure; HttpOnly',
    );
  });
  it('seuls les témoins « __Host- » sont transmis, préfixe retiré', () => {
    expect(filtrerCookie('__Host-s=1; s=pirate; autre=2')).toBe('s=1');
    expect(filtrerCookie('s=pirate')).toBeUndefined();
    expect(filtrerCookie(undefined)).toBeUndefined();
  });
});
