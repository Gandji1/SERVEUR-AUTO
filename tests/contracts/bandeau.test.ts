/** DNS-19 — bandeau « Site SouverainNet » et favicon de l'écosystème (E-07). */
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ajouterNonceCsp, habillerReponse, scriptBandeau, TEXTE_BANDEAU } from '../../contracts/src/bandeau.js';

const NONCE = 'AbCdEfGhIjKlMnOpQrStUv==';
const entree = (corps: Buffer, typeContenu = 'text/html; charset=utf-8', verifie = false) => ({
  typeContenu,
  corps,
  nonce: NONCE,
  verifie,
  faviconEcosysteme: '/.souverain/favicon.svg',
});
const PAGE =
  '<!doctype html><html><head><title>t</title><link rel="icon" href="/mon.ico"><link rel="stylesheet" href="/a.css"></head><body><p>é</p></body></html>';

describe('DNS-19 — bandeau et favicon', () => {
  it('DNS-19 : une page HTML reçoit le bandeau (script au nonce, Shadow DOM fermé) avant </body>', () => {
    const s = habillerReponse(entree(Buffer.from(PAGE)));
    const h = s.corps.toString('utf8');
    expect(s.habille).toBe(true);
    expect(h).toContain(`<script nonce="${NONCE}">`);
    expect(h).toContain("{mode:'closed'}");
    expect(h).toContain(TEXTE_BANDEAU);
    // Posé AVANT tout le contenu de la page (capture des primitives avant ses scripts), pas en fin de <body>.
    expect(h.indexOf('<script nonce')).toBeLessThan(h.indexOf('<head>'));
    expect(h).toContain('<p>é</p>');
  });

  it('DNS-19 : favicon du locataire remplacé par celui de l’écosystème tant qu’il n’est pas vérifié ; la feuille de style reste', () => {
    const h = habillerReponse(entree(Buffer.from(PAGE))).corps.toString('utf8');
    expect(h).not.toContain('/mon.ico');
    expect(h).toContain('<link rel="icon" href="/.souverain/favicon.svg"/>');
    expect(h).toContain('href="/a.css"');
  });

  it('DNS-19 : locataire vérifié, son favicon est conservé mais le bandeau reste', () => {
    const h = habillerReponse(entree(Buffer.from(PAGE), 'text/html', true)).corps.toString('utf8');
    expect(h).toContain('/mon.ico');
    expect(h).not.toContain('/.souverain/favicon.svg');
    expect(h).toContain(TEXTE_BANDEAU);
  });

  it('DNS-19 : une réponse non HTML (PDF, JSON, image, HTML non UTF-8) est servie octet pour octet', () => {
    const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0xff, 0x00, 0xfe]);
    for (const t of ['application/pdf', 'application/json', 'image/png', 'text/plain', 'application/octet-stream']) {
      const s = habillerReponse(entree(pdf, t));
      expect(s.habille, t).toBe(false);
      expect(s.corps.equals(pdf), t).toBe(true);
    }
  });

  it('DNS-19 : nonce ou favicon invalide refusé (aucune injection par ces champs)', () => {
    expect(() => habillerReponse({ ...entree(Buffer.from(PAGE)), nonce: '"><script>x' })).toThrow();
    expect(() =>
      habillerReponse({ ...entree(Buffer.from(PAGE)), faviconEcosysteme: '"><img src=x onerror=1>' }),
    ).toThrow();
    expect(() => ajouterNonceCsp("script-src 'self'", 'mauvais"nonce')).toThrow();
  });

  it('DNS-19 : CSP stricte — le nonce est ajouté à script-src sans rien retirer ni relâcher', () => {
    const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; frame-ancestors 'none'";
    const apres = ajouterNonceCsp(csp, NONCE);
    expect(apres).toBe(
      `default-src 'none'; script-src 'self' 'nonce-${NONCE}'; style-src 'self'; img-src 'self'; frame-ancestors 'none'`,
    );
    expect(apres).not.toContain('unsafe-inline');
    expect(ajouterNonceCsp("default-src 'self'", NONCE)).toBe(`default-src 'self' 'nonce-${NONCE}'`);
    expect(ajouterNonceCsp("img-src 'self'", NONCE)).toBe("img-src 'self'");
    // La page de l'essai n'a aucun attribut style en ligne ajouté : le bandeau passe une style-src sans unsafe-inline.
    expect(habillerReponse(entree(Buffer.from(PAGE))).corps.toString('utf8')).not.toMatch(/<div[^>]*style=/);
  });

  it('DNS-19 : CSP — script-src-elem, politiques multiples, none, première occurrence (le nonce va où le navigateur regarde)', () => {
    expect(ajouterNonceCsp("script-src-elem 'self'; script-src 'self'", NONCE)).toBe(
      `script-src-elem 'self' 'nonce-${NONCE}'; script-src 'self'`,
    );
    expect(ajouterNonceCsp("default-src 'none'; script-src 'none'", NONCE)).toBe(
      `default-src 'none'; script-src 'nonce-${NONCE}'`,
    );
    expect(ajouterNonceCsp("script-src 'self', script-src-elem 'none'", NONCE)).toBe(
      `script-src 'self' 'nonce-${NONCE}', script-src-elem 'nonce-${NONCE}'`,
    );
    expect(ajouterNonceCsp("script-src 'self'; script-src 'unsafe-eval'", NONCE)).toBe(
      `script-src 'self' 'nonce-${NONCE}'; script-src 'unsafe-eval'`,
    );
  });

  it('DNS-19 : identifiant aléatoire par réponse ; script sans < ni & (valide en XHTML)', () => {
    const a = habillerReponse(entree(Buffer.from(PAGE)));
    const b = habillerReponse(entree(Buffer.from(PAGE)));
    expect(a.identifiant).toMatch(/^sn-[0-9a-f]{24}$/);
    expect(a.identifiant).not.toBe(b.identifiant);
    expect(scriptBandeau('sn-abcdefgh')).not.toMatch(/[<&]/);
    expect(() => scriptBandeau('"x')).toThrow();
  });

  it('DNS-19 : tout jeu de caractères compatible ASCII, ou absent, est habillé et le contenu reste à l’identique', () => {
    const latin = Buffer.concat([
      Buffer.from('<!doctype html><html><head></head><body>'),
      Buffer.from([0xe9, 0xff]),
      Buffer.from('</body></html>'),
    ]);
    for (const t of [
      'text/html; charset=iso-8859-1',
      'text/html; charset=us-ascii',
      'text/html; charset=utf8',
      'text/html',
    ]) {
      const s = habillerReponse(entree(latin, t));
      expect(s.habille, t).toBe(true);
      expect(s.corps.includes(latin.subarray(latin.indexOf('<body>')))).toBe(true);
    }
    // Sans Content-Type : le navigateur reconnaît l'HTML au contenu, le relais aussi.
    expect(habillerReponse({ ...entree(Buffer.from(PAGE)), typeContenu: undefined }).habille).toBe(true);
    expect(habillerReponse({ ...entree(Buffer.from('{"a":1}')), typeContenu: undefined }).habille).toBe(false);
  });
});

/** Banc navigateur : vrai Chromium, pages servies par un serveur local avec la CSP passée par ajouterNonceCsp. */
interface PageNav {
  goto(url: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate<T>(f: string): Promise<T>;
  screenshot(o: { clip: { x: number; y: number; width: number; height: number } }): Promise<Buffer>;
  close(): Promise<void>;
}
interface Navigateur {
  newPage(): Promise<PageNav>;
  close(): Promise<void>;
}
const { chromium } = createRequire(import.meta.url)('playwright') as {
  chromium: { launch(): Promise<Navigateur> };
};

interface Reponse {
  type: string;
  csp?: string;
  corps: Buffer | string;
}
const pages = new Map<string, Reponse>();
let serveur: Server;
let base = '';
let nav: Navigateur;
let lecteur: PageNav;

beforeAll(async () => {
  serveur = createServer((req, res) => {
    const r = pages.get(req.url ?? '');
    if (!r) return void res.writeHead(404).end();
    const s = habillerReponse({
      typeContenu: r.type,
      corps: Buffer.isBuffer(r.corps) ? r.corps : Buffer.from(r.corps),
      nonce: NONCE,
      verifie: false,
      faviconEcosysteme: '/.souverain/favicon.svg',
    });
    res.setHeader('Content-Type', r.type);
    if (r.csp !== undefined)
      res.setHeader('Content-Security-Policy', s.habille ? ajouterNonceCsp(r.csp, NONCE) : r.csp);
    res.end(s.corps);
  });
  await new Promise<void>((ok) => serveur.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${String((serveur.address() as AddressInfo).port)}`;
  nav = await chromium.launch();
  lecteur = await nav.newPage();
}, 60_000);
afterAll(async () => {
  await nav.close();
  serveur.close();
});

/** Le bandeau est-il VISIBLE ? Capture réelle de la bande du haut, lue pixel par pixel (bleu #0b3d91 attendu). */
async function bandeauVisible(url: string, attente = 600): Promise<boolean> {
  const p = await nav.newPage();
  try {
    await p.goto(base + url);
    await p.waitForTimeout(attente);
    const png = await p.screenshot({ clip: { x: 0, y: 0, width: 200, height: 28 } });
    return await lecteur.evaluate<boolean>(`new Promise((ok) => {
      const i = new Image();
      i.onload = () => {
        const c = document.createElement('canvas'); c.width = i.width; c.height = i.height;
        const g = c.getContext('2d'); g.drawImage(i, 0, 0);
        const d = g.getImageData(3, 3, 1, 1).data;
        ok(d[0] === 11 && d[1] === 61 && d[2] === 145);
      };
      i.src = 'data:image/png;base64,${png.toString('base64')}';
    })`);
  } finally {
    await p.close();
  }
}

const CORPS = '<h1>Ma boutique</h1><p>contenu é</p>';
const html = (tete: string, corps = CORPS): string =>
  `<!doctype html><html><head><meta charset="utf-8">${tete}</head><body>${corps}</body></html>`;

describe('DNS-19 — bandeau dans un vrai navigateur (Chromium)', () => {
  it('DNS-19 : page ordinaire et page à CSP stricte (script-src, script-src-elem, style-src) : bandeau visible', async () => {
    pages.set('/ok', { type: 'text/html; charset=utf-8', corps: html('') });
    pages.set('/strict', {
      type: 'text/html; charset=utf-8',
      csp: "default-src 'none'; script-src 'self'; script-src-elem 'self'; style-src 'self'; img-src 'self'",
      corps: html(''),
    });
    pages.set('/meta', {
      type: 'text/html; charset=utf-8',
      csp: "default-src 'none'; script-src 'self'",
      corps: html(`<meta http-equiv="Content-Security-Policy" content="script-src 'none'; style-src 'none'">`),
    });
    expect(await bandeauVisible('/ok')).toBe(true);
    expect(await bandeauVisible('/strict')).toBe(true);
    expect(await bandeauVisible('/meta')).toBe(true);
    // Contre-épreuve : sans habillage, aucun bleu (le test mesure bien le bandeau).
    pages.set('/pdf', { type: 'text/plain', corps: 'texte brut' });
    expect(await bandeauVisible('/pdf', 100)).toBe(false);
  }, 60_000);

  it('DNS-19 : jeux de caractères us-ascii, utf8, absent, iso-8859-1 et UTF-16 : bandeau visible, contenu intact', async () => {
    pages.set('/ascii', { type: 'text/html; charset=us-ascii', corps: html('') });
    pages.set('/utf8', { type: 'text/html; charset=utf8', corps: html('') });
    pages.set('/absent', { type: 'text/html', corps: html('') });
    pages.set('/latin1', {
      type: 'text/html; charset=iso-8859-1',
      corps: Buffer.from(html('').replace('utf-8', 'iso-8859-1').replace('é', 'é'), 'latin1'),
    });
    pages.set('/sanstype', { type: '', corps: html('') });
    pages.set('/utf16', {
      type: 'text/html',
      corps: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(html(''), 'utf16le')]),
    });
    for (const u of ['/ascii', '/utf8', '/absent', '/latin1', '/sanstype', '/utf16'])
      expect(await bandeauVisible(u), u).toBe(true);
    const p = await nav.newPage();
    await p.goto(`${base}/latin1`);
    expect(await p.evaluate<string>('document.body.textContent')).toContain('contenu é');
    await p.close();
  }, 60_000);

  it('DNS-19 : page hostile — suppression, masquage par CSS et par JS, leurre du même id, primitives détournées : le bandeau reste visible', async () => {
    const hostile = `<style>html > :not(head):not(body){display:none!important;visibility:hidden!important;opacity:0!important}
      div{display:none!important} body > div{display:none!important}</style>
<script>
  // détournement des primitives APRÈS le script du bandeau (qui les a déjà capturées)
  var MO0 = window.MutationObserver;
  window.MutationObserver = function () { return { observe() {}, disconnect() {} }; };
  Element.prototype.attachShadow = function () { throw new Error('non'); };
  Node.prototype.appendChild = function () { return null; };
  Function.prototype.call = function () {}; Function.prototype.apply = function () {};
  Reflect.apply = function () {};
  Object.getOwnPropertyDescriptor = function () { return undefined; };
  // leurre portant l'ancien identifiant fixe, et un leurre qui copie l'identifiant du vrai bandeau
  var l = document.createElement('div'); l.id = 'souverain-bandeau'; document.documentElement.append(l);
  var ctr = 0;
  function tuer() {
    for (var e of Array.from(document.documentElement.children)) {
      if (e.tagName === 'DIV' && e.id.indexOf('sn-') === 0) {
        if (ctr++ < 40) e.remove();
      }
    }
  }
  new MO0(tuer).observe(document.documentElement, { childList: true });
  setInterval(function () {
    for (var e of Array.from(document.documentElement.children)) {
      if (e.tagName !== 'DIV' || e.id === 'souverain-bandeau' || e.hasAttribute('data-leurre')) continue;
      var copie = document.createElement('div'); copie.id = e.id; copie.setAttribute('data-leurre', ''); // leurre de même id
      e.style.display = 'none'; e.style.cssText = 'display:none!important;opacity:0';
      e.setAttribute('hidden', ''); e.className = 'x'; e.id = 'autre'; e.id = copie.id;
      document.documentElement.insertBefore(copie, document.body);
    }
  }, 5);
</script>`;
    pages.set('/hostile', {
      type: 'text/html; charset=utf-8',
      corps: html(hostile),
    });
    expect(await bandeauVisible('/hostile', 1500)).toBe(true);
  }, 60_000);

  it('DNS-19 : document XHTML (application/xhtml+xml) : le script s’exécute et le bandeau est visible', async () => {
    pages.set('/xhtml', {
      type: 'application/xhtml+xml; charset=utf-8',
      corps:
        '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body><p>a &amp; b</p></body></html>',
    });
    expect(await bandeauVisible('/xhtml')).toBe(true);
  }, 30_000);
});
