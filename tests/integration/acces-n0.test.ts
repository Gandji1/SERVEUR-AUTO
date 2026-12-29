/**
 * T4-01, T4-02 — serveur de l'accès sans installation, sur PostgreSQL et serveur NestJS RÉELS : configuration signée des
 * domaines publics (AUT-16, PKI-11, CLI-02), page d'amorçage et redirection sans redirection ouverte (CLI-01, CLI-05,
 * CLI-18, CLI-25, E-02), amorçages de repli (CLI-03), perte d'un domaine d'amorçage (CLI-21, côté serveur).
 * Non vérifié ici : navigateurs et appareils réels, domaines et certificats réels, Public Suffix List.
 */
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attribuer, reserver } from '../../apps/api/src/domaine/noms.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import {
  empreinteSha256,
  MESSAGE_ACTIVATION,
  PROCEDURE_N2,
  PROPOSITION_N2,
  qrEnSvg,
  verifierEmpreinte,
} from '../../contracts/src/index.js';
import { genererConfiguration, lireRegistrePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import { banc, type Banc } from './api-base.js';
import { signataire, type Signataire } from './liste-signee.js';

let b: Banc;
let s: Signataire;
const sfx = randomBytes(3).toString('hex');
const DOM = {
  a1: `acces-un-${sfx}.fr`,
  a2: `acces-deux-${sfx}.net`,
  id: `identite-${sfx}.org`,
  c1: `contenus-${sfx}.com`,
  c2: `contenus-${sfx}.eu`,
  al: `alignees-${sfx}.io`,
};
const D = (role: string, domaine: string, o: Record<string, unknown> = {}): Record<string, unknown> => ({
  role,
  domaine,
  bureau: 'Bureau 1',
  emetteur: 'Emetteur 1',
  expireLe: '2036-01-01T00:00:00Z',
  certificatExpireLe: '2037-01-01T00:00:00Z',
  ...o,
});
const complete = (serie: number, perdus: string[] = []): Buffer =>
  Buffer.from(
    JSON.stringify({
      version: 1,
      serie,
      domaines: [
        D('amorcage', DOM.a1),
        D('amorcage', DOM.a2, { bureau: 'Bureau 2', emetteur: 'Emetteur 2' }),
        D('identite', DOM.id),
        D('contenus', DOM.c1, { psl: 'inscrite' }),
        D('contenus_secours', DOM.c2, { bureau: 'Bureau 2' }),
        D('contenus_alignees', DOM.al),
      ].map((d) => (perdus.includes(d['domaine'] as string) ? { ...d, etat: 'perdu' } : d)),
    }),
  );

async function brut(
  url: string,
  methode: 'GET' | 'POST' = 'GET',
  o: { corps?: unknown; entetes?: Record<string, string>; garderDebit?: boolean } = {},
): Promise<{ statut: number; corps: string; entetes: Record<string, string | string[] | number | undefined> }> {
  if (o.garderDebit !== true) await b.viderDebit();
  const r = await b.serveur.app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: methode,
      url,
      headers: o.entetes ?? {},
      ...(o.corps !== undefined ? { payload: JSON.stringify(o.corps) } : {}),
    });
  return { statut: r.statusCode, corps: r.body, entetes: r.headers };
}
const A = '/api/v1/acces';
const charger = async (contenu: Buffer, signature = s.signer(contenu), cle = crypto.randomUUID()) => {
  await b.viderDebit();
  return brut(`${A}/configuration`, 'POST', {
    corps: { contenu: contenu.toString('base64'), signature },
    entetes: { 'content-type': 'application/json', 'idempotency-key': cle },
  });
};

let utilisateur = '';
let organisation = '';
async function extension(nom: string): Promise<string> {
  return transaction(b.pool, async (c) => {
    const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
      nom,
      utilisateur,
    ]);
    const id = e.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: id,
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: 'essai',
    });
    return id;
  });
}
async function nomActif(etiquette: string, extensionId: string): Promise<void> {
  const x = { auteur: 'essai:acces', correlation: 'essai-acces' };
  await transaction(b.pool, async (c) => {
    const n = await reserver(c, x, etiquette, extensionId);
    await attribuer(c, x, n.id, organisation);
  });
}

beforeAll(async () => {
  s = signataire();
  b = await banc({ config: { clesConfiguration: s.cles } });
  const l = await b.locataire();
  organisation = l.organisationId;
  utilisateur = await transaction(b.pool, async (c) => {
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [`acces-${sfx}`],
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
    return id;
  });
  const bni = await extension('bni');
  const nete = await extension('nete');
  await extension('orphelin');
  await nomActif('boutique', bni);
  await nomActif('pirate', bni);
  await nomActif('banque', nete);
}, 120_000);

afterAll(async () => {
  await b.fermer();
});

describe('AUT-16, PKI-11, CLI-02 — chargement de la configuration signée des domaines publics', () => {
  it('CLI-02 : sans configuration chargée, aucune page ni fichier (503), rien n’est inventé', async () => {
    for (const u of ['ouvrir/boutique.bni', 'amorcage.json', 'portail', 'qr.svg', 'n2/boutique.bni'])
      expect((await brut(`${A}/${u}`)).statut, u).toBe(503);
    const m = await brut(`${A}/metrics`);
    expect(m.corps).toContain('amorcage_configure 0');
  });

  it('AUT-16 : une configuration non signée, mal signée ou signée par une clé inconnue est refusée (422)', async () => {
    const contenu = complete(1);
    const autre = signataire();
    expect((await charger(contenu, autre.signer(contenu))).statut).toBe(422);
    expect((await charger(contenu, s.signer(Buffer.from('autre')))).statut).toBe(422);
    expect((await charger(contenu, 'A'.repeat(86) + '==')).statut).toBe(422);
    expect((await brut(`${A}/amorcage.json`)).statut).toBe(503);
  });

  it('CLI-02 : le chargement exige la clé d’idempotence (POST public) et un corps strict', async () => {
    const contenu = complete(1);
    const sans = await brut(`${A}/configuration`, 'POST', {
      corps: { contenu: contenu.toString('base64'), signature: s.signer(contenu) },
      entetes: { 'content-type': 'application/json' },
    });
    expect(sans.statut).toBe(400);
    expect(
      (
        await brut(`${A}/configuration`, 'POST', {
          corps: { contenu: 'pas du base64 !', signature: 'x' },
          entetes: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
        })
      ).statut,
    ).toBe(400);
  });

  it('INV-02, E-01 : refus d’un domaine public sous une extension souveraine, ou imbriqué dans un autre', async () => {
    const mal = (domaines: unknown[]): Buffer => Buffer.from(JSON.stringify({ version: 1, serie: 1, domaines }));
    for (const c of [
      mal([D('amorcage', `acces-${sfx}.bni`)]),
      mal([D('amorcage', `a-${sfx}.fr`), D('contenus', `c.a-${sfx}.fr`)]),
      mal([]),
    ]) {
      const r = await charger(c);
      expect(r.statut, r.corps).toBe(422);
    }
  });

  it('AUT-16 : chargement, écarts rendus, rechargement idempotent, retour en arrière refusé (409)', async () => {
    const r1 = await charger(complete(1));
    expect(r1.statut, r1.corps).toBe(200);
    const j = JSON.parse(r1.corps) as { empreinte: string; serie: number; ecarts: string[]; inchangee: boolean };
    expect(j).toMatchObject({ serie: 1, inchangee: false });
    expect(j.empreinte).toBe(empreinteSha256(complete(1)));
    expect(j.ecarts).toEqual([]);
    const r2 = await charger(complete(1));
    expect(JSON.parse(r2.corps)).toMatchObject({ inchangee: true });
    // Même série, autre contenu : refus ; série plus ancienne : refus.
    const autre = complete(1, [DOM.a1]);
    expect((await charger(autre)).statut).toBe(409);
    expect((await charger(complete(2))).statut).toBe(200);
    const recul = await charger(complete(1));
    expect(recul.statut).toBe(409);
    expect(recul.corps).toContain('CONFIG_ROLLBACK');
  });

  it('CLI-02 : la base refuse elle-même un recul de série et un secret glissé dans le fichier (ADM-12)', async () => {
    await expect(b.pool.query('UPDATE configuration_domaines SET serie = 1')).rejects.toMatchObject({ code: '23514' });
    await expect(
      b.pool.query('UPDATE configuration_domaines SET contenu = $1', ['-----BEGIN PRIVATE KEY-----\nabc']),
    ).rejects.toMatchObject({
      code: '23514',
    });
  });
});

const donneesPage = (html: string): { sondes: { sonde: string; cible: string }[]; delai: number; bloque: boolean } =>
  JSON.parse(/<script type="application\/json" id="donnees">(.*?)<\/script>/s.exec(html)?.[1] ?? '{}') as {
    sondes: { sonde: string; cible: string }[];
    delai: number;
    bloque: boolean;
  };
const hotesDe = (texte: string): string[] =>
  [...texte.matchAll(/https?:\/\/([^/"'<>\s\\]+)/g)].map((m) => m[1] ?? '').filter((h) => !h.startsWith('www.w3.org'));
const corpsBalise = (html: string): string => /<body([^>]*)>/.exec(html)?.[1] ?? '';

describe('CLI-01, CLI-18, CLI-25, E-02 — page d’amorçage : ouverture immédiate en N0', () => {
  it('CLI-18, CLI-25 : le site s’ouvre en N0 sans message — une sonde puis une cible par domaine de contenus, principal d’abord', async () => {
    const r = await brut(`${A}/ouvrir/boutique.bni`);
    expect(r.statut).toBe(200);
    expect(String(r.entetes['content-type'])).toContain('text/html');
    expect(r.entetes['location']).toBeUndefined();
    const d = donneesPage(r.corps);
    expect(d.bloque).toBe(false);
    expect(d.sondes).toEqual([
      { sonde: `https://sonde.c.${DOM.c1}/`, cible: `https://boutique--bni.c.${DOM.c1}/` },
      { sonde: `https://sonde.c.${DOM.c2}/`, cible: `https://boutique--bni.c.${DOM.c2}/` },
    ]);
    // E-02 §2 : le message n'est pas affiché tant que la sonde n'a pas échoué.
    expect(corpsBalise(r.corps)).not.toContain('bloque');
    expect(r.corps).toContain('#bloque,#proposition{display:none}');
    // Sans script, un lien ouvre le site en N0.
    expect(r.corps).toContain(`<noscript><p><a href="https://boutique--bni.c.${DOM.c1}/">`);
  });

  it('E-01 : une origine par site — jamais par chemin ; deux sites, deux origines ; sous-domaine aplati', async () => {
    const a = donneesPage((await brut(`${A}/ouvrir/boutique.bni`)).corps).sondes[0]?.cible ?? '';
    const p = donneesPage((await brut(`${A}/ouvrir/pirate.bni`)).corps).sondes[0]?.cible ?? '';
    expect(new URL(a).origin).not.toBe(new URL(p).origin);
    for (const u of [a, p]) expect(new URL(u).pathname).toBe('/');
    const sub = donneesPage((await brut(`${A}/ouvrir/shop.boutique.bni`)).corps).sondes[0]?.cible;
    expect(sub).toBe(`https://shop--boutique--bni.c.${DOM.c1}/`);
  });

  it('CLI-01 : le message EXACT, le bouton Oui et « Ce que cela installe » ne paraissent qu’au blocage', async () => {
    const r = await brut(`${A}/ouvrir/boutique.bni?bloque=1`);
    expect(r.statut).toBe(200);
    expect(corpsBalise(r.corps)).toContain('class="bloque"');
    expect(r.corps).toContain(`<p id="message">${MESSAGE_ACTIVATION}</p>`);
    expect(r.corps).toMatch(/<a class="bouton" id="oui" href="\/n2\/boutique\.bni">Oui<\/a>/);
    expect(r.corps).toContain('>Ce que cela installe</a>');
    // INV-09 : l'accès sans installation reste proposé tant qu'une passerelle de contenus existe.
    expect(r.corps).toContain('Continuer sans installer');
    expect(donneesPage(r.corps).bloque).toBe(true);
  });

  it('CLI-01 : politique de contenu stricte — empreintes du script et de la feuille de style, aucun unsafe-inline', async () => {
    const r = await brut(`${A}/ouvrir/boutique.bni`);
    const csp = String(r.entetes['content-security-policy']);
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain(`connect-src https://sonde.c.${DOM.c1} https://sonde.c.${DOM.c2}`);
    const script = /<script>(.*?)<\/script>/s.exec(r.corps)?.[1] ?? '';
    const hash = createHash('sha256').update(script).digest('base64');
    expect(csp).toContain(`script-src 'sha256-${hash}'`);
    const style = /<style>(.*?)<\/style>/s.exec(r.corps)?.[1] ?? '';
    expect(csp).toContain(`style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'`);
    expect(String(r.entetes['referrer-policy'])).toBe('no-referrer');
  });

  it('E-01 §1, D2 : un nom d’extension alignée n’est servi que sous le domaine des extensions alignées', async () => {
    const al = donneesPage((await brut(`${A}/ouvrir/banque.nete`)).corps).sondes;
    expect(al).toEqual([{ sonde: `https://sonde.c.${DOM.al}/`, cible: `https://banque--nete.c.${DOM.al}/` }]);
    const normal = donneesPage((await brut(`${A}/ouvrir/boutique.bni`)).corps).sondes;
    expect(normal.some((x) => x.cible.includes(DOM.al))).toBe(false);
  });

  it('CLI-29 : le « Oui » ouvre la procédure N2 complète ; aucun installeur n’est inventé ; le repli N0 reste', async () => {
    const r = await brut(`${A}/n2/boutique.bni`);
    const j = JSON.parse(r.corps) as Record<string, unknown>;
    expect(r.statut).toBe(200);
    expect(j['consentement']).toEqual({ porte: 'procedure_n2', etapes: [...PROCEDURE_N2], annulable: true });
    expect(j['installeurs']).toEqual([]);
    expect(j['disponible']).toBe(false);
    expect(j['repli']).toEqual([`https://boutique--bni.c.${DOM.c1}/`, `https://boutique--bni.c.${DOM.c2}/`]);
  });

  it('CLI-25 : la proposition d’un niveau supérieur est non bloquante, une fois par session, au libellé figé', async () => {
    const r = JSON.parse((await brut(`${A}/proposition/boutique.bni`)).corps) as Record<string, unknown>;
    expect(r).toMatchObject({ texte: PROPOSITION_N2.texte, bloquante: false, unefoisParSession: true });
    expect(String(r['fragment'])).toContain(PROPOSITION_N2.plusTard);
    expect((await brut(`${A}/proposition/evil.example`)).statut).toBe(400);
  });
});

describe('CLI-05 — aucune redirection ouverte', () => {
  const AUTORISES = (): Set<string> =>
    new Set([
      `acces.${DOM.a1}`,
      `acces.${DOM.a2}`,
      ...[DOM.c1, DOM.c2, DOM.al].flatMap((d) => [`sonde.c.${d}`, `boutique--bni.c.${d}`, `banque--nete.c.${d}`]),
    ]);
  it.each([
    ['evil.example', 400],
    ['boutique.com', 400],
    ['boutique.bni.evil.com', 400],
    ['bout--ique.bni', 400],
    ['a.bni', 400],
    ['boutique.bni.', 400],
    ['%2F%2Fevil.example', 400],
    ['boutique.bni%0d%0aLocation:%20https:%2F%2Fevil.example', 400],
    ['boutique.bni%00', 400],
    ['b%C3%B4utique.bni', 400],
    ['inconnu.bni', 404],
    ['quelquun.orphelin', 404],
  ])('CLI-05 : « %s » → %i, aucun en-tête Location, aucune adresse étrangère dans la réponse', async (nom, statut) => {
    const r = await brut(`${A}/ouvrir/${nom}`);
    expect(r.statut).toBe(statut);
    expect(r.entetes['location']).toBeUndefined();
    // Le refus est un document JSON (problème RFC 9457), jamais une page : aucune adresse n'y est suivie.
    expect(String(r.entetes['content-type'])).toContain('json');
    expect(r.corps).not.toContain('<a ');
  });

  it('CLI-05, CLI-18 : un nom seulement réservé (jamais attribué, génération 0) n’obtient aucune origine N0 (404)', async () => {
    const bni = (await b.pool.query<{ id: string }>("SELECT id FROM extensions WHERE nom = 'bni'")).rows[0]?.id ?? '';
    await transaction(b.pool, async (c) => {
      await reserver(c, { auteur: 'essai:acces', correlation: 'essai-reserve' }, 'seulement-reserve', bni);
    });
    const r = await brut(`${A}/ouvrir/seulement-reserve.bni`);
    expect(r.statut).toBe(404);
    expect(r.entetes['location']).toBeUndefined();
  });

  it('CLI-05 : les paramètres de la requête ne changent jamais la destination (next, url, redirect, Host, X-Forwarded)', async () => {
    const r = await brut(
      `${A}/ouvrir/boutique.bni?next=https://evil.example&url=//evil.example&redirect=https://evil.example&bloque=1`,
      'GET',
      {
        entetes: { host: 'evil.example', 'x-forwarded-host': 'evil.example', referer: 'https://evil.example/' },
      },
    );
    expect(r.statut).toBe(200);
    expect(r.corps).not.toContain('evil');
    expect(r.entetes['location']).toBeUndefined();
  });

  it('CLI-05 : toute adresse de la page est un hôte de la configuration signée (amorçage ou contenus)', async () => {
    for (const nom of ['boutique.bni', 'banque.nete'])
      for (const q of ['', '?bloque=1']) {
        const r = await brut(`${A}/ouvrir/${nom}${q}`);
        for (const h of hotesDe(r.corps)) expect(AUTORISES().has(h), `${nom}${q} → ${h}`).toBe(true);
      }
  });
});

describe('CLI-03 — amorçages de repli : fichier avec empreinte vérifiable, portail local, QR code', () => {
  it('CLI-03 : le fichier d’amorçage est EXACTEMENT le contenu signé ; empreinte et signature se vérifient hors ligne', async () => {
    const attendu = complete(2);
    const f = await brut(`${A}/amorcage.json`);
    expect(f.statut).toBe(200);
    expect(f.corps).toBe(attendu.toString('utf8'));
    const h = await brut(`${A}/amorcage.json.sha256`);
    expect(h.corps).toBe(`${empreinteSha256(attendu)}  amorcage.json\n`);
    expect(verifierEmpreinte(f.corps, h.corps.split(' ')[0] ?? '')).toBe(true);
    const sig = (await brut(`${A}/amorcage.json.sig`)).corps.trim();
    expect(verify(null, Buffer.from(f.corps), createPublicKey(s.pem), Buffer.from(sig, 'base64'))).toBe(true);
    expect(f.entetes['etag']).toBe(`"${empreinteSha256(attendu)}"`);
  });

  it('CLI-03 : un fichier altéré d’un octet ne passe ni la signature ni l’empreinte', async () => {
    const f = (await brut(`${A}/amorcage.json`)).corps;
    const h = (await brut(`${A}/amorcage.json.sha256`)).corps.split(' ')[0] ?? '';
    const sig = Buffer.from((await brut(`${A}/amorcage.json.sig`)).corps.trim(), 'base64');
    const altere = f.replace(DOM.a1, DOM.a1.replace('acces', 'accfs'));
    expect(altere).not.toBe(f);
    expect(verifierEmpreinte(altere, h)).toBe(false);
    expect(verify(null, Buffer.from(altere), createPublicKey(s.pem), sig)).toBe(false);
  });

  it('CLI-03 : portail du réseau local — adresses d’amorçage, empreinte lisible, lien du fichier, code QR', async () => {
    const r = await brut(`${A}/portail`);
    expect(r.statut).toBe(200);
    expect(r.corps).toContain(`https://acces.${DOM.a1}/`);
    expect(r.corps).toContain(`https://acces.${DOM.a2}/`);
    expect(r.corps).toContain(empreinteSha256(complete(2)).replace(/(.{4})(?=.)/g, '$1 '));
    expect(r.corps).toContain('href="/amorcage.json"');
    expect(r.corps).toContain('src="/qr.svg"');
    expect(r.corps).not.toContain('<script');
  });

  it('CLI-03 : code QR de l’amorçage — adresse bâtie depuis la configuration signée et un nom validé', async () => {
    const q = await brut(`${A}/qr.svg`);
    expect(String(q.entetes['content-type'])).toContain('image/svg+xml');
    expect(q.corps).toBe(qrEnSvg(`https://acces.${DOM.a1}/portail`));
    const n = await brut(`${A}/qr.svg?nom=Boutique.BNI`);
    expect(n.corps).toBe(qrEnSvg(`https://acces.${DOM.a1}/ouvrir/boutique.bni`));
    for (const mauvais of ['evil.example', 'https://evil.example', 'boutique.bni/../x', 'boutique.com'])
      expect((await brut(`${A}/qr.svg?nom=${encodeURIComponent(mauvais)}`)).statut, mauvais).toBe(400);
  });

  it('E-01 §3 : les suffixes à inscrire sur la Public Suffix List sont servis (c.<domaine> de chaque domaine de contenus)', async () => {
    const r = await brut(`${A}/psl`);
    expect(r.corps.trim().split('\n')).toEqual([`c.${DOM.al}`, `c.${DOM.c1}`, `c.${DOM.c2}`].sort());
  });
});

describe('AUT-16, PKI-11 — mesures d’expiration pour la supervision', () => {
  it('OBS-01 : les métriques portent les noms attendus par alertes.yml, avec les dates de la configuration signée', async () => {
    const m = (await brut(`${A}/metrics`)).corps;
    const ts = Math.floor(Date.parse('2036-01-01T00:00:00Z') / 1000);
    expect(m).toContain(
      `domaine_amorcage_expiration_timestamp_secondes{ressource="${DOM.a1}",role="amorcage"} ${String(ts)}`,
    );
    expect(m).toContain('certificat_amorcage_expiration_timestamp_secondes{ressource=');
    expect(m).toContain('amorcage_configure 1');
    expect(m).toContain('amorcage_conforme 1');
    // c2 et al n'ont pas d'inscription PSL : 2 domaines à inscrire (c1 est « inscrite »).
    expect(m).toContain('domaines_psl_a_inscrire 2');
  });
});

describe('CLI-21, AUT-16 — perte d’un domaine d’amorçage : sans effet sur l’accès', () => {
  it('CLI-21 : un domaine d’amorçage perdu disparaît des adresses proposées ; le site s’ouvre toujours', async () => {
    const r = await charger(complete(3, [DOM.a1]));
    expect(r.statut, r.corps).toBe(200);
    expect(JSON.parse(r.corps)).toMatchObject({ serie: 3 });
    expect((JSON.parse(r.corps) as { ecarts: string[] }).ecarts).toContain('AMORCAGE_MOINS_DE_DEUX');
    const page = await brut(`${A}/ouvrir/boutique.bni?bloque=1`);
    expect(page.statut).toBe(200);
    expect(page.corps).toContain(`https://acces.${DOM.a2}/ouvrir/boutique.bni`);
    expect(page.corps).not.toContain(DOM.a1);
    expect(donneesPage(page.corps).sondes).toHaveLength(2);
    expect((await brut(`${A}/portail`)).corps).not.toContain(DOM.a1);
    expect((await brut(`${A}/qr.svg`)).corps).toBe(qrEnSvg(`https://acces.${DOM.a2}/portail`));
    const m = (await brut(`${A}/metrics`)).corps;
    expect(m).not.toContain(`ressource="${DOM.a1}"`);
    expect(m).toContain('amorcage_conforme 0');
    expect(m).toContain('amorcage_ecart{ecart="AMORCAGE_MOINS_DE_DEUX"} 1');
    // Le fichier de repli est celui de la nouvelle série signée.
    expect((await brut(`${A}/amorcage.json`)).corps).toBe(complete(3, [DOM.a1]).toString('utf8'));
  });

  it('CLI-21 : un domaine de contenus perdu — le site reste ouvert par le domaine de secours ; tous perdus : 503 net', async () => {
    expect((await charger(complete(4, [DOM.a1, DOM.c1]))).statut).toBe(200);
    const d = donneesPage((await brut(`${A}/ouvrir/boutique.bni`)).corps);
    expect(d.sondes).toEqual([{ sonde: `https://sonde.c.${DOM.c2}/`, cible: `https://boutique--bni.c.${DOM.c2}/` }]);
    expect((await charger(complete(5, [DOM.a1, DOM.c1, DOM.c2]))).statut).toBe(200);
    const r = await brut(`${A}/ouvrir/boutique.bni`);
    expect(r.statut).toBe(503);
    expect(r.corps).toContain('ACCESS_UNAVAILABLE');
  });

  it('CLI-21 : tous les domaines d’amorçage perdus — plus de QR (503), le fichier signé reste servi', async () => {
    expect((await charger(complete(6, [DOM.a1, DOM.a2]))).statut).toBe(200);
    expect((await brut(`${A}/qr.svg`)).statut).toBe(503);
    expect((await brut(`${A}/amorcage.json`)).statut).toBe(200);
  });
});

describe('CLI-02 — le chargement de la configuration est protégé contre l’essai répété', () => {
  it('SEC-07 (même politique) : après 5 essais d’une même adresse, la requête suivante est limitée (429)', async () => {
    await b.viderDebit();
    const contenu = complete(99);
    const statuts: number[] = [];
    for (let i = 0; i < 7; i++)
      statuts.push(
        (
          await brut(`${A}/configuration`, 'POST', {
            corps: { contenu: contenu.toString('base64'), signature: 'A'.repeat(86) + '==' },
            entetes: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
            garderDebit: true,
          })
        ).statut,
      );
    expect(statuts.slice(0, 5).every((x) => x === 422)).toBe(true);
    expect(statuts[6]).toBe(429);
  });

  it('CLI-02 : sans clé de confiance configurée, aucun chargement (503)', async () => {
    const sans = await banc();
    try {
      const contenu = complete(1);
      const r = await sans.serveur.app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: 'POST',
          url: `${A}/configuration`,
          headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
          payload: JSON.stringify({ contenu: contenu.toString('base64'), signature: s.signer(contenu) }),
        });
      expect(r.statusCode).toBe(503);
    } finally {
      await sans.fermer();
    }
  });
});

describe('CLI-18, CLI-02, PKI-07 — la passerelle de l’accès est GÉNÉRÉE depuis le registre et la configuration signée', () => {
  const REGION = 'region-n0';
  const OPT = {
    socketAdmin: '/run/passerelle/admin.sock',
    dossierJournal: '/var/log/passerelle',
    dossierDonnees: '/data',
    certificatsInternes: true,
    acces: { amontApi: '10.42.0.9:8443' },
  };

  it('CLI-18 : routes, générations et configuration lues en base produisent amorçage, contenus principal et secours, apex', async () => {
    const c = await charger(complete(10, [DOM.a2]));
    expect(c.statut, c.corps).toBe(200);
    await b.proprietaire.query(
      `INSERT INTO routes_passerelle (nom, region, amont, en_ligne_le, niveau_crs, websocket, debit_par_minute)
       VALUES ('boutique.bni', $1, '10.42.0.7:8080', now() - interval '20 days', 2, false, 600),
              ('banque.nete', $1, '10.42.0.8:8080', now() - interval '20 days', 2, false, 600),
              ('sans-nom.bni', $1, '10.42.0.8:8080', now() - interval '20 days', 2, false, 600)`,
      [REGION],
    );
    const reg = await lireRegistrePasserelle(b.pool, REGION);
    expect(reg.accesErreur).toBeUndefined();
    expect(reg.acces?.empreinte).toMatch(/^[0-9a-f]{64}$/);
    expect(reg.acces?.generations?.get('boutique.bni')).toBeGreaterThanOrEqual(1);
    const g = genererConfiguration(reg.routes, reg.derogations, {
      ...OPT,
      maintenant: new Date(),
      extensionsAlignees: reg.extensionsAlignees,
      acces: { ...OPT.acces, ...reg.acces },
    });
    const gen = String(reg.acces?.generations?.get('boutique.bni'));
    const suffixe = gen === '1' ? '' : `--g${gen}`;
    // Domaine d'amorçage perdu : absent ; l'autre est servi.
    expect(g.caddyfile).toContain(`acces.${DOM.a1} {`);
    expect(g.caddyfile).not.toContain(`acces.${DOM.a2}`);
    // Contenus : principal et secours servent le site ; une extension alignée seulement sous le domaine des alignées.
    expect(g.caddyfile).toContain(`boutique--bni${suffixe}.c.${DOM.c1}`);
    expect(g.caddyfile).toContain(`boutique--bni${suffixe}.c.${DOM.c2}`);
    expect(g.caddyfile).not.toContain(`boutique--bni${suffixe}.c.${DOM.al}`);
    expect(g.caddyfile).not.toMatch(new RegExp(`banque--nete[^\\n]*\\.c\\.${DOM.c1.replace(/\./g, '\\.')}`));
    expect(g.caddyfile).toMatch(new RegExp(`banque--nete[^\\n]*\\.c\\.${DOM.al.replace(/\./g, '\\.')}`));
    // Un nom du registre de passerelle sans nom enregistré : anomalie écrite, jamais servi en silence.
    expect(g.anomalies.some((a) => a.startsWith('sans-nom.bni'))).toBe(true);
    expect(g.caddyfile).toContain(`*.c.${DOM.c1} {`);
    expect(g.caddyfile).toContain('max-age=31536000; includeSubDomains; preload');
  });

  it('CLI-02 : une nouvelle série signée change l’empreinte lue (la passerelle se régénère), jamais en arrière', async () => {
    const avant = (await lireRegistrePasserelle(b.pool, REGION)).acces?.empreinte;
    expect((await charger(complete(11, [DOM.a2, DOM.c2]))).statut).toBe(200);
    const apres = (await lireRegistrePasserelle(b.pool, REGION)).acces?.empreinte;
    expect(apres).toMatch(/^[0-9a-f]{64}$/);
    expect(apres).not.toBe(avant);
  });

  it('AUT-16 : sans configuration chargée, rien de l’accès n’est généré et les sites restent servis', async () => {
    const reg = await lireRegistrePasserelle(b.pool, REGION);
    const g = genererConfiguration(reg.routes, reg.derogations, {
      ...OPT,
      maintenant: new Date(),
      extensionsAlignees: reg.extensionsAlignees,
    });
    expect(g.caddyfile).toContain('boutique.bni {');
    expect(g.caddyfile).not.toContain(`acces.${DOM.a1}`);
    expect(g.caddyfile).not.toContain('.c.');
  });
});
