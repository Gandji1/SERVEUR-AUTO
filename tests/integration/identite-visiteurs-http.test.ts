/**
 * T5-02, SVC-01, SVC-02, SVC-03, JUR-07 — routes de l'annuaire et du compte souverain sur l'API réelle (NestJS, PostgreSQL
 * et Valkey réels), avec le fournisseur OIDC de test local (op-local.ts) : Keycloak est injoignable ici.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { routesPlateforme } from '../../apps/api/src/http/serveur.js';
import type { ConfigVisiteurs } from '../../apps/api/src/domaine/oidc-visiteurs.js';
import { banc, requete, type Banc, type Locataire } from './api-base.js';
import { FournisseurLocal } from './op-local.js';
import { creerApplicationEssai } from './services-banc.js';
import { activerPourEssai, AdminLocal } from './visiteurs-banc.js';

const op = new FournisseurLocal();
const admin = new AdminLocal();
let b: Banc;
let cfg: ConfigVisiteurs;
const sfx = randomBytes(3).toString('hex');
const ORIGINE = 'https://compte.essai';
let n = 0;

beforeAll(async () => {
  await op.demarrer();
  cfg = {
    issuer: op.issuer,
    client: 'souverain-compte',
    redirection: `${ORIGINE}/api/v1/compte-souverain/retour`,
    origine: ORIGINE,
    jetonUrl: op.jetonUrl,
    clesUrl: op.clesUrl,
    admin,
  };
  op.clients.set(cfg.client, { redirectUris: [cfg.redirection] });
  b = await banc({ config: { visiteurs: cfg } });
}, 120_000);
afterAll(async () => {
  await b.fermer();
  await op.arreter();
});

const get = async (url: string, o: { jeton?: string; cookie?: string } = {}) => {
  await b.viderDebit();
  return requete(b.serveur, 'GET', url, {
    ...(o.jeton !== undefined ? { jeton: o.jeton } : {}),
    ...(o.cookie !== undefined ? { entetes: { cookie: o.cookie } } : {}),
  });
};
const post = async (
  url: string,
  o: { jeton?: string; corps?: unknown; cookie?: string; origine?: string | null; cle?: string } = {},
) => {
  await b.viderDebit();
  return requete(b.serveur, 'POST', url, {
    ...(o.jeton !== undefined ? { jeton: o.jeton } : {}),
    corps: o.corps ?? {},
    ...(o.cle !== undefined ? { cle: o.cle } : {}),
    entetes: {
      ...(o.cookie !== undefined ? { cookie: o.cookie } : {}),
      ...(o.origine !== null ? { origin: o.origine ?? ORIGINE } : {}),
    },
  });
};

async function application(l: Locataire) {
  return creerApplicationEssai(b.proprietaire, { organisationId: l.organisationId });
}

describe('SVC-13 — sans service actif, rien n’est servi aux visiteurs', () => {
  it('SVC-13 : recherche et connexion répondent 503 SERVICE_INACTIVE tant que le service n’est pas actif', async () => {
    expect(await get('/api/v1/annuaire/recherche')).toMatchObject({ statut: 503, corps: { code: 'SERVICE_INACTIVE' } });
    expect(await get('/api/v1/compte-souverain/connexion')).toMatchObject({
      statut: 503,
      corps: { code: 'SERVICE_INACTIVE' },
    });
    expect(await get('/api/v1/compte-souverain/moi')).toMatchObject({ statut: 503 });
  });
});

describe('SVC-01 — routes du locataire et recherche publique', () => {
  let l: Locataire;
  let autre: Locataire;
  beforeAll(async () => {
    await activerPourEssai(b.pool, b.proprietaire, 'annuaire');
    l = await b.locataire();
    autre = await b.locataire();
  });

  it('SVC-01 : consentement par le locataire ; sans jeton 401, sans la portée d’écriture 403, autre organisation 404', async () => {
    const a = await application(l);
    const corps = {
      consentement: true,
      titre: `Atelier ${sfx}`,
      categorie: 'artisanat',
      motsCles: ['bois', 'Menuiserie'],
    };
    expect((await post(`/api/v1/applications/${a.id}/annuaire`, { corps })).statut).toBe(401);
    const lecture = await b.jetonDe(l, ['applications:lire']);
    expect((await post(`/api/v1/applications/${a.id}/annuaire`, { jeton: lecture, corps })).statut).toBe(403);
    expect((await post(`/api/v1/applications/${a.id}/annuaire`, { jeton: autre.jeton, corps })).statut).toBe(404);
    expect((await get(`/api/v1/applications/${a.id}/annuaire`, { jeton: autre.jeton })).statut).toBe(404);
    expect((await get(`/api/v1/applications/${a.id}/annuaire`, { jeton: l.jeton })).corps).toMatchObject({
      consentement: false,
    });
    const ok = await post(`/api/v1/applications/${a.id}/annuaire`, { jeton: l.jeton, corps });
    expect(ok).toMatchObject({
      statut: 200,
      corps: { consentement: true, indexe: true, motsCles: ['bois', 'menuiserie'] },
    });
    expect((await get(`/api/v1/applications/${a.id}/annuaire`, { jeton: l.jeton })).corps).toMatchObject({
      consentement: true,
      titre: `Atelier ${sfx}`,
    });
  });

  it('SVC-01 : corps invalide 400 (champ inconnu, forme) ; idempotence : même clé, même corps rejoué', async () => {
    const a = await application(l);
    const u = `/api/v1/applications/${a.id}/annuaire`;
    for (const corps of [
      {},
      { consentement: true, extra: 1 },
      { consentement: 'oui' },
      { consentement: true, titre: 'ok ok', categorie: 'Pas Ok' },
      { consentement: true },
    ])
      expect((await post(u, { jeton: l.jeton, corps })).statut, JSON.stringify(corps)).toBe(400);
    const cle = crypto.randomUUID();
    const corps = { consentement: true, titre: 'Titre ok', categorie: 'jeux' };
    const r1 = await post(u, { jeton: l.jeton, corps, cle });
    const r2 = await post(u, { jeton: l.jeton, corps, cle });
    expect(r2.statut).toBe(200);
    expect(r2.entetes['idempotent-replayed']).toBe('true');
    expect(r2.corps).toEqual(r1.corps);
  });

  it('SVC-01 : la recherche publique (sans jeton) ne rend que des champs publics, pagine, refuse filtre inconnu et curseur altéré', async () => {
    const k = `kz${sfx}`;
    const apps = [await application(l), await application(l), await application(l)];
    for (const [i, a] of apps.entries())
      await post(`/api/v1/applications/${a.id}/annuaire`, {
        jeton: l.jeton,
        corps: { consentement: true, titre: `Site ${k} ${String(i)}`, categorie: 'divers', motsCles: [] },
      });
    const p1 = await get(`/api/v1/annuaire/recherche?q=${k}&limite=2`);
    expect(p1.statut).toBe(200);
    const e1 = p1.corps['elements'] as Record<string, unknown>[];
    expect(e1).toHaveLength(2);
    expect(Object.keys(e1[0] ?? {}).sort()).toEqual(['categorie', 'domaine', 'motsCles', 'nom', 'titre']);
    expect(typeof p1.corps['suivant']).toBe('string');
    const p2 = await get(
      `/api/v1/annuaire/recherche?q=${k}&limite=2&curseur=${encodeURIComponent(String(p1.corps['suivant']))}`,
    );
    expect((p2.corps['elements'] as unknown[]).length).toBe(1);
    expect(p2.corps['suivant']).toBeNull();
    expect(
      (
        await get(
          `/api/v1/annuaire/recherche?q=${k}&limite=2&curseur=${encodeURIComponent(String(p1.corps['suivant']))}x`,
        )
      ).statut,
    ).toBe(400);
    expect((await get(`/api/v1/annuaire/recherche?inconnu=1`)).statut).toBe(400);
    expect((await get(`/api/v1/annuaire/recherche?categorie=PAS%20OK`)).statut).toBe(400);
    expect((await get(`/api/v1/annuaire/recherche?q=${'a'.repeat(101)}`)).statut).toBe(400);
  });

  it('SVC-01 : le retrait par le locataire retire le site de la recherche aussitôt ; refaire un retrait est sans effet', async () => {
    const a = await application(l);
    const u = `/api/v1/applications/${a.id}/annuaire`;
    const t = `Retrait ${sfx}`;
    await post(u, { jeton: l.jeton, corps: { consentement: true, titre: t, categorie: 'divers' } });
    expect(((await get(`/api/v1/annuaire/recherche?q=retrait%20${sfx}`)).corps['elements'] as unknown[]).length).toBe(
      1,
    );
    expect((await post(u, { jeton: l.jeton, corps: { consentement: false } })).corps).toMatchObject({
      consentement: false,
    });
    expect(((await get(`/api/v1/annuaire/recherche?q=retrait%20${sfx}`)).corps['elements'] as unknown[]).length).toBe(
      0,
    );
    expect((await post(u, { jeton: l.jeton, corps: { consentement: false } })).statut).toBe(200);
  });
});

describe('SVC-02 — adoption du compte souverain par une application', () => {
  let l: Locataire;
  let autre: Locataire;
  beforeAll(async () => {
    l = await b.locataire();
    autre = await b.locataire();
  });

  it('SVC-02 : adoption avec adresses exactes, client généré strict ; retrait ; redirection non validée : 422', async () => {
    const a = await application(l);
    const u = `/api/v1/applications/${a.id}/identite-visiteurs`;
    expect((await get(u, { jeton: l.jeton })).corps).toMatchObject({ adoptee: false });
    for (const uri of [
      'https://evil.example/cb',
      'https://a.b/*',
      'http://a.b/cb',
      'https://a.b/cb?x=1',
      'https://a.b:444/cb',
    ])
      expect(await post(u, { jeton: l.jeton, corps: { adopter: true, redirectUris: [uri] } }), uri).toMatchObject({
        statut: 422,
        corps: { code: 'REDIRECT_URI_REFUSED' },
      });
    expect((await post(u, { jeton: l.jeton, corps: { adopter: true } })).statut).toBe(400);
    expect(
      (await post(u, { jeton: autre.jeton, corps: { adopter: true, redirectUris: ['https://a.b/cb'] } })).statut,
    ).toBe(404);
    const ok = await post(u, { jeton: l.jeton, corps: { adopter: true, redirectUris: ['https://a.b/cb'] } });
    expect(ok).toMatchObject({
      statut: 200,
      corps: {
        adoptee: true,
        emetteur: op.issuer,
        pkce: 'S256',
        client: { publicClient: true, implicitFlowEnabled: false },
      },
    });
    expect((await get(u, { jeton: l.jeton })).corps).toMatchObject({ adoptee: true, redirectUris: ['https://a.b/cb'] });
    expect((await post(u, { jeton: l.jeton, corps: { adopter: false } })).corps).toMatchObject({ adoptee: false });
  });
});

describe('SVC-02, JUR-07 — console « mon compte souverain » de bout en bout', () => {
  const cookies = (r: { entetes: Record<string, unknown> }): string[] =>
    ([] as string[]).concat((r.entetes['set-cookie'] as string | string[] | undefined) ?? []);
  const nom = (c: string): string => c.split(';')[0] ?? '';

  /** Le navigateur : suit la redirection vers le fournisseur de test, puis revient avec les paramètres. */
  async function seConnecter(s = `v-${sfx}-${String(++n)}`) {
    const d = await get('/api/v1/compte-souverain/connexion');
    expect(d.statut).toBe(302);
    const temoin = cookies(d)
      .map(nom)
      .find((c) => c.startsWith('__Host-souverain-visiteur-connexion='));
    expect(cookies(d).join(';')).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    const a = op.autoriser(String(d.entetes['location']), s);
    if ('refus' in a) throw new Error(a.refus);
    const r = await get(`/api/v1/compte-souverain/retour?${a.retour.toString()}`, { cookie: temoin ?? '' });
    return { r, s, temoin: temoin ?? '', params: a.retour };
  }
  const session = (r: { entetes: Record<string, unknown> }): string =>
    cookies(r)
      .map(nom)
      .find((c) => c.startsWith('__Host-souverain-visiteur=')) ?? '';

  beforeAll(async () => {
    await activerPourEssai(b.pool, b.proprietaire, 'identite');
  });

  it('SVC-02 : connexion, session en témoin __Host- HttpOnly Secure SameSite=Strict, compte courant', async () => {
    const c = await seConnecter();
    expect(c.r.statut).toBe(302);
    expect(c.r.entetes['location']).toBe(`${ORIGINE}/`);
    const sc = cookies(c.r).find((x) => x.startsWith('__Host-souverain-visiteur='));
    expect(sc).toMatch(/Path=\/; HttpOnly; Secure; SameSite=Strict/);
    const moi = await get('/api/v1/compte-souverain/moi', { cookie: session(c.r) });
    expect(moi).toMatchObject({ statut: 200, corps: { compteId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string } });
    expect((await get('/api/v1/compte-souverain/moi')).statut).toBe(401);
    expect(
      (await get('/api/v1/compte-souverain/moi', { cookie: '__Host-souverain-visiteur=' + 'a'.repeat(43) })).statut,
    ).toBe(401);
  });

  it('SVC-02 : retour rejoué, état d’un autre navigateur, iss absent ou étranger : refusés (401 générique), aucune session', async () => {
    const c = await seConnecter();
    // Rejeu du même retour (même témoin, même état) : refusé.
    const rejeu = await get(`/api/v1/compte-souverain/retour?${c.params.toString()}`, { cookie: c.temoin });
    expect(rejeu).toMatchObject({ statut: 401, corps: { code: 'LOGIN_FAILED' } });
    expect(cookies(rejeu).some((x) => x.startsWith('__Host-souverain-visiteur='))).toBe(false);
    // CSRF : témoin d'un autre navigateur.
    const d1 = await get('/api/v1/compte-souverain/connexion');
    const a1 = op.autoriser(String(d1.entetes['location']), 'attaquant-' + sfx);
    if ('refus' in a1) throw new Error(a1.refus);
    const d2 = await get('/api/v1/compte-souverain/connexion');
    const temoinVictime = cookies(d2).map(nom)[0] ?? '';
    expect(
      (await get(`/api/v1/compte-souverain/retour?${a1.retour.toString()}`, { cookie: temoinVictime })).statut,
    ).toBe(401);
    // Mix-up : iss absent ou d'un autre émetteur.
    for (const iss of [undefined, 'https://id.attaquant.exemple/realms/visiteurs']) {
      const d = await get('/api/v1/compte-souverain/connexion');
      const a = op.autoriser(String(d.entetes['location']), 'm-' + sfx);
      if ('refus' in a) throw new Error(a.refus);
      if (iss === undefined) a.retour.delete('iss');
      else a.retour.set('iss', iss);
      const echanges = op.echanges.length;
      expect(
        (await get(`/api/v1/compte-souverain/retour?${a.retour.toString()}`, { cookie: cookies(d).map(nom)[0] ?? '' }))
          .statut,
      ).toBe(401);
      expect(op.echanges.length).toBe(echanges);
    }
  });

  it('JUR-07 : export en fichier, avec le profil Keycloak et l’empreinte ; rien sans session', async () => {
    const s = `v-${sfx}-export`;
    admin.utilisateurs.set(s, { profil: { username: 'fatou' }, consentements: [] });
    const c = await seConnecter(s);
    expect((await get('/api/v1/compte-souverain/export')).statut).toBe(401);
    const e = await get('/api/v1/compte-souverain/export', { cookie: session(c.r) });
    expect(e.statut).toBe(200);
    expect(String(e.entetes['content-disposition'])).toMatch(/attachment/);
    expect(e.corps).toMatchObject({
      donnees: { identite: { disponible: true, profil: { username: 'fatou' } } },
      empreinte: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
    });
  });

  it('JUR-07 : suppression refusée sans origine, d’une autre origine, sans confirmation, ou sans authentification récente ; puis acceptée', async () => {
    const s = `v-${sfx}-suppr`;
    admin.utilisateurs.set(s, { profil: { username: 'del' }, consentements: [] });
    const c = await seConnecter(s);
    const ck = session(c.r);
    const u = '/api/v1/compte-souverain/actions/supprimer';
    // CSRF : pas d'en-tête Origin, ou une autre origine.
    expect((await post(u, { cookie: ck, corps: { confirmation: 'SUPPRIMER' }, origine: null })).corps).toMatchObject({
      code: 'CSRF_ORIGIN',
    });
    expect(
      (await post(u, { cookie: ck, corps: { confirmation: 'SUPPRIMER' }, origine: 'https://attaquant.exemple' }))
        .statut,
    ).toBe(403);
    expect((await post(u, { corps: { confirmation: 'SUPPRIMER' } })).statut).toBe(401);
    expect((await post(u, { cookie: ck, corps: {} })).statut).toBe(400);
    // Authentification trop ancienne : reconnexion exigée.
    await b.proprietaire.query("UPDATE sessions_visiteurs SET authentifie_le = now() - interval '1 hour'");
    expect(await post(u, { cookie: ck, corps: { confirmation: 'SUPPRIMER' } })).toMatchObject({
      statut: 401,
      corps: { code: 'REAUTH_REQUIRED' },
    });
    expect(admin.utilisateurs.has(s)).toBe(true);
    // Reconnexion, puis suppression.
    const c2 = await seConnecter(s);
    const ok = await post(u, { cookie: session(c2.r), corps: { confirmation: 'SUPPRIMER' } });
    expect(ok).toMatchObject({ statut: 200, corps: { supprime: true, identite: 'SUPPRIMEE' } });
    expect(admin.utilisateurs.has(s)).toBe(false);
    // Plus rien ne fonctionne : session, export, reconnexion avec un jeton valide.
    expect((await get('/api/v1/compte-souverain/moi', { cookie: session(c2.r) })).statut).toBe(401);
    expect((await get('/api/v1/compte-souverain/export', { cookie: ck })).statut).toBe(401);
    const apres = await seConnecter(s);
    expect(apres.r).toMatchObject({ statut: 403, corps: { code: 'ACCOUNT_DELETED' } });
  });

  it('SVC-02 : déconnexion (origine contrôlée) : la session est révoquée pour de bon', async () => {
    const c = await seConnecter();
    const ck = session(c.r);
    expect((await post('/api/v1/compte-souverain/deconnexion', { cookie: ck, origine: null })).statut).toBe(403);
    const d = await post('/api/v1/compte-souverain/deconnexion', { cookie: ck });
    expect(d).toMatchObject({
      statut: 200,
      corps: { finSession: expect.stringContaining('/protocol/openid-connect/logout') as string },
    });
    expect((await get('/api/v1/compte-souverain/moi', { cookie: ck })).statut).toBe(401);
  });
});

describe('SVC-02 — inventaire des routes', () => {
  it('SVC-02 : les routes du compte souverain ne figurent pas parmi les routes de plateforme (aucun droit de plateforme requis ni accordé)', () => {
    const chemins = routesPlateforme().map((r) => r.chemin);
    expect(chemins.filter((c) => c.includes('compte-souverain') || c.includes('annuaire'))).toEqual([]);
  });
  it('SVC-02 : identité des visiteurs non configurée : les routes répondent 404', async () => {
    const sans = await banc();
    try {
      const r = await requete(sans.serveur, 'GET', '/api/v1/compte-souverain/connexion');
      expect(r.statut).toBe(404);
    } finally {
      await sans.fermer();
    }
  });
});
