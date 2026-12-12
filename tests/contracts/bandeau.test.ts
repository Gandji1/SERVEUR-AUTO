/** DNS-19 — bandeau « Site SouverainNet » et favicon de l'écosystème (E-07). */
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  ajouterNonceCsp,
  habillerReponse,
  ID_BANDEAU,
  scriptBandeau,
  TEXTE_BANDEAU,
} from '../../contracts/src/bandeau.js';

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
    expect(h).toContain("attachShadow({mode:'closed'})");
    expect(h).toContain(TEXTE_BANDEAU);
    expect(h.indexOf('<script nonce')).toBeLessThan(h.indexOf('</body>'));
    expect(h).toContain('<p>é</p>');
  });

  it('DNS-19 : favicon du locataire remplacé par celui de l’écosystème tant qu’il n’est pas vérifié ; la feuille de style reste', () => {
    const h = habillerReponse(entree(Buffer.from(PAGE))).corps.toString('utf8');
    expect(h).not.toContain('/mon.ico');
    expect(h).toContain('<link rel="icon" href="/.souverain/favicon.svg">');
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
    for (const t of ['application/pdf', 'application/json', 'image/png', '', 'text/html; charset=iso-8859-1']) {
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

  it('DNS-19 : une page qui retire le bandeau en JavaScript le voit réapparaître (observateur)', () => {
    // DOM minimal : un parent, un élément « bandeau » ajouté ou retiré, un observateur qui rappelle m() à chaque changement.
    const enfants: { id: string }[] = [];
    const rappels: (() => void)[] = [];
    let ombre: string | undefined;
    const doc = {
      getElementById: (id: string) => enfants.find((e) => e.id === id) ?? null,
      createElement: () => ({
        id: '',
        textContent: '',
        attachShadow: (o: { mode: string }) => {
          ombre = o.mode;
          return { adoptedStyleSheets: [], appendChild: () => undefined };
        },
      }),
      body: { appendChild: (e: { id: string }) => void enfants.push(e) },
      documentElement: {},
    };
    class Observateur {
      constructor(rappel: () => void) {
        rappels.push(rappel);
      }
      observe(): void {}
    }
    class Feuille {
      replaceSync(): void {}
    }
    runInNewContext(scriptBandeau(), { document: doc, MutationObserver: Observateur, CSSStyleSheet: Feuille });
    expect(enfants.map((e) => e.id)).toEqual([ID_BANDEAU]);
    expect(ombre).toBe('closed');
    enfants.length = 0; // la page retire le bandeau
    for (const r of rappels) r(); // le navigateur notifie l'observateur
    expect(enfants.map((e) => e.id)).toEqual([ID_BANDEAU]);
    for (const r of rappels) r(); // pas de doublon
    expect(enfants).toHaveLength(1);
  });
});
