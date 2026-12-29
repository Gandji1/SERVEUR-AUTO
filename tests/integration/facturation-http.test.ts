/**
 * T5-06 — routes `/api/v1/billing` : droits (ADM-01), cloisonnement des locataires, idempotence (API-04, E-22), erreurs
 * (API-02), factures simultanées par l'API réelle (FIN-02). Serveur NestJS réel sur PostgreSQL réel ; jetons de la
 * plateforme signés par une vraie clé (VerificateurOidc), jetons de locataire créés par le code de production.
 */
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifierSerie } from '../../apps/api/src/domaine/facturation-tarifs.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { banc, requete, type Banc, type Locataire } from './api-base.js';
import {
  moisPasse,
  nouvelleApplication,
  poserMesures,
  preparerPlateforme,
  PRIX_ESSAI,
  PARAMETRES_ESSAI,
  type BancFacturation,
} from './facturation-banc.js';

const ISS = 'https://id.essai/realms/plateforme';
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
function jetonOidc(sujet: string): string {
  const t = `${enc({ alg: 'ES256', kid: 'e1', typ: 'JWT' })}.${enc({
    iss: ISS,
    sub: sujet,
    aud: 'souverain-api',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 240,
  })}`;
  const s = createSign('SHA256').update(t).sign({ key: ec.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${t}.${s.toString('base64url')}`;
}

let b: Banc;
let pf: BancFacturation['plateforme'];
const sfx = randomBytes(3).toString('hex');
const sujets = { super: `sup-${sfx}`, auditeur: `aud-${sfx}`, operateur: `ope-${sfx}`, support: `spt-${sfx}` };
let A: Locataire;
let B: Locataire;
let lecteurA = '';
let sansPortee = '';
const MOIS = moisPasse(2);
const oidc = (r: keyof typeof sujets): string => jetonOidc(sujets[r]);
const code = (r: { statut: number; corps: Record<string, unknown> }): [number, unknown] => [r.statut, r.corps['code']];

async function compte(sujet: string, role: string): Promise<void> {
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
    await c.query('INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, $2)', [id, role]);
  });
}
async function api(
  methode: 'GET' | 'POST',
  url: string,
  jeton: string | undefined,
  o: { corps?: unknown; cle?: string | null } = {},
): ReturnType<typeof requete> {
  await b.viderDebit();
  return requete(b.serveur, methode, url, {
    ...(jeton !== undefined ? { jeton } : {}),
    ...(o.corps !== undefined ? { corps: o.corps } : {}),
    ...(o.cle !== undefined ? { cle: o.cle } : {}),
  });
}
async function mesurer(l: Locataire, classe: 'bronze' | 'or' = 'bronze'): Promise<void> {
  const nom = await nouvelleApplication(b.pool, pf, l.organisationId, classe);
  await poserMesures(b.pool, l.organisationId, nom, MOIS, {
    memoire: 2 ** 30,
    processeur: 500,
    stockage: 2 * 2 ** 30,
    trafic: 3 * 2 ** 30,
  });
}
const emettre = (l: Locataire, jeton = oidc('super')) =>
  api('POST', '/api/v1/billing/invoices', jeton, { corps: { organisationId: l.organisationId, mois: MOIS } });

beforeAll(async () => {
  const verif = new VerificateurOidc([{ issuer: ISS, realm: 'plateforme', audience: 'souverain-api' }], Date.now, () =>
    Promise.resolve({ keys: [{ ...ec.publicKey.export({ format: 'jwk' }), kid: 'e1', use: 'sig' }] }),
  );
  b = await banc({ config: { oidc: verif } });
  pf = await preparerPlateforme(b.pool);
  for (const [k, role] of [
    ['super', 'super_administrateur'],
    ['auditeur', 'auditeur'],
    ['operateur', 'operateur'],
    ['support', 'support'],
  ] as const)
    await compte(sujets[k], role);
  A = await b.locataire();
  B = await b.locataire();
  lecteurA = await b.jetonDe(A, ['consommation:lire']);
  sansPortee = await b.jetonDe(A, ['applications:lire']);
}, 180_000);
afterAll(async () => {
  await b.fermer();
});

describe('FIN-01, FIN-02 — configuration par l’API (paramètres, plans, séries) : droits et idempotence', () => {
  it('ADM-01 : seul le super-administrateur écrit ; l’auditeur lit ; opérateur et support sont refusés ; un jeton de locataire est refusé', async () => {
    const corps = PARAMETRES_ESSAI;
    for (const r of ['auditeur', 'operateur', 'support'] as const)
      expect(code(await api('POST', '/api/v1/billing/settings', oidc(r), { corps })), r).toEqual([403, 'FORBIDDEN']);
    expect((await api('POST', '/api/v1/billing/settings', A.jeton, { corps })).statut).toBe(401);
    expect((await api('POST', '/api/v1/billing/settings', undefined, { corps })).statut).toBe(401);
    expect((await api('GET', '/api/v1/billing/settings', oidc('auditeur'))).statut).toBe(200);
    expect(code(await api('GET', '/api/v1/billing/settings', oidc('operateur')))).toEqual([403, 'FORBIDDEN']);
    expect(code(await api('GET', '/api/v1/billing/settings', A.jeton))[0]).toBe(401);
  });

  it('FIN-02 : sans paramètres ni série, l’émission est refusée (409, échec fermé) ; ensuite tout se publie et se relit', async () => {
    await mesurer(A);
    expect(code(await emettre(A))).toEqual([409, 'BILLING_NOT_CONFIGURED']);
    const p = await api('POST', '/api/v1/billing/settings', oidc('super'), { corps: PARAMETRES_ESSAI });
    expect(p.statut, JSON.stringify(p.corps)).toBe(201);
    expect(p.corps['version']).toBe(1);
    expect(code(await emettre(A))).toEqual([409, 'BILLING_SERIES_MISSING']);
    for (const classe of ['statique', 'bronze', 'argent', 'or'] as const) {
      const r = await api('POST', '/api/v1/billing/plans', oidc('super'), {
        corps: { classe, libelle: `Plan ${classe}`, effetLe: '2020-01-01T00:00:00Z', prix: PRIX_ESSAI[classe] },
      });
      expect(r.statut, JSON.stringify(r.corps)).toBe(201);
    }
    for (const [code_, type, prefixe] of [
      ['f-mere', 'facture', 'FAC-MERE'],
      ['a-mere', 'avoir', 'AVO-MERE'],
    ] as const) {
      const r = await api('POST', '/api/v1/billing/series', oidc('super'), {
        corps: { code: code_, type, region: 'mere', prefixe, largeur: 6 },
      });
      expect(r.statut, JSON.stringify(r.corps)).toBe(201);
    }
    expect(
      code(
        await api('POST', '/api/v1/billing/series', oidc('super'), {
          corps: { code: 'f-bis', type: 'facture', region: 'mere', prefixe: 'X', largeur: 6 },
        }),
      ),
    ).toEqual([409, 'BILLING_SERIES_EXISTS']);
    const plans = await api('GET', '/api/v1/billing/plans?classe=bronze', lecteurA);
    expect((plans.corps['elements'] as { prix: unknown }[])[0]?.prix).toEqual(PRIX_ESSAI.bronze);
    expect(code(await api('GET', '/api/v1/billing/plans?classe=platine', lecteurA))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
  });

  it('API-04, E-22 : la clé d’idempotence est obligatoire ; même clé et même corps → même réponse rejouée ; même clé et autre corps → 422', async () => {
    expect(code(await api('POST', '/api/v1/billing/cost-models', oidc('super'), { corps: {}, cle: null }))).toEqual([
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
    ]);
    const cle = crypto.randomUUID();
    const corps = {
      mois: moisPasse(9),
      categorie: 'energie',
      montant: 5000,
      devise: 'XOF',
      source: 'facture-fournisseur-1',
    };
    const r1 = await api('POST', '/api/v1/billing/actual-costs', oidc('super'), { corps, cle });
    expect(r1.statut).toBe(201);
    const r2 = await api('POST', '/api/v1/billing/actual-costs', oidc('super'), { corps, cle });
    expect([r2.statut, r2.entetes['idempotent-replayed'], r2.corps['id']]).toEqual([201, 'true', r1.corps['id']]);
    expect(
      code(
        await api('POST', '/api/v1/billing/actual-costs', oidc('super'), { corps: { ...corps, montant: 1 }, cle }),
      )[0],
    ).toBe(422);
    expect(code(await api('POST', '/api/v1/billing/actual-costs', oidc('super'), { corps }))).toEqual([
      409,
      'ACTUAL_COST_DUPLICATE',
    ]);
  });
});

describe('FIN-02 — émission, lecture, cloisonnement des locataires', () => {
  let factureA = '';
  let factureB = '';

  it('FIN-02 : émission → 201 avec numéro, totaux et lignes ; la répéter → 200 rejouée, la même facture, aucun numéro de plus', async () => {
    const r = await emettre(A);
    expect(r.statut, JSON.stringify(r.corps)).toBe(201);
    factureA = r.corps['id'] as string;
    expect(r.entetes['location']).toBe(`/api/v1/billing/invoices/${factureA}`);
    expect(r.corps).toMatchObject({
      organisationId: A.organisationId,
      totalHt: 7650,
      totalTaxes: 1377,
      totalTtc: 9027,
      solde: 9027,
      statut: 'impayee',
    });
    expect(String(r.corps['numero'])).toMatch(/^FAC-MERE-000001$/);
    const bis = await emettre(A);
    expect([bis.statut, bis.entetes['idempotent-replayed'], bis.corps['id']]).toEqual([200, 'true', factureA]);
    await mesurer(B);
    const rb = await emettre(B);
    factureB = rb.corps['id'] as string;
    expect(rb.corps['numero']).toBe('FAC-MERE-000002');
    expect((await verifierSerie(b.pool, 'f-mere')).sansTrou).toBe(true);
    const v = await api('GET', '/api/v1/billing/series/f-mere/verification', oidc('auditeur'));
    expect(v.corps).toMatchObject({ documents: 2, dernier: 2, doublons: 0, trous: [], sansTrou: true });
  });

  it('ADM-01 : un jeton de locataire n’émet pas ; l’auditeur, l’opérateur et le support non plus', async () => {
    for (const r of ['auditeur', 'operateur', 'support'] as const)
      expect(code(await emettre(A, oidc(r))), r).toEqual([403, 'FORBIDDEN']);
    expect((await emettre(A, A.jeton)).statut).toBe(401);
    expect((await emettre(A, lecteurA)).statut).toBe(401);
  });

  it('FIN-02 : un locataire lit SES factures (liste et détail) et pas celles d’un autre : 404, sans fuite d’existence', async () => {
    const liste = await api('GET', '/api/v1/billing/invoices', lecteurA);
    expect((liste.corps['elements'] as { id: string }[]).map((e) => e.id)).toEqual([factureA]);
    const detail = await api('GET', `/api/v1/billing/invoices/${factureA}`, lecteurA);
    expect(detail.statut).toBe(200);
    expect(detail.corps).not.toHaveProperty('emisePar');
    expect((detail.corps['lignes'] as unknown[]).length).toBe(4);
    expect(code(await api('GET', `/api/v1/billing/invoices/${factureB}`, lecteurA))).toEqual([
      404,
      'INVOICE_NOT_FOUND',
    ]);
    expect(
      code(await api('GET', `/api/v1/billing/invoices/${factureA}`, await b.jetonDe(B, ['consommation:lire']))),
    ).toEqual([404, 'INVOICE_NOT_FOUND']);
    expect(code(await api('GET', `/api/v1/billing/invoices?organisationId=${B.organisationId}`, lecteurA))).toEqual([
      404,
      'ORGANIZATION_NOT_FOUND',
    ]);
    expect(code(await api('GET', '/api/v1/billing/invoices/pas-un-identifiant', lecteurA))).toEqual([
      404,
      'INVOICE_NOT_FOUND',
    ]);
    expect((await api('GET', '/api/v1/billing/invoices', sansPortee)).statut).toBe(403);
    expect((await api('GET', '/api/v1/billing/invoices', undefined)).statut).toBe(401);
  });

  it('ADM-01 : la plateforme (super-administrateur, auditeur) voit toutes les factures, avec l’émetteur ; opérateur et support non', async () => {
    for (const r of ['super', 'auditeur'] as const) {
      const liste = await api('GET', '/api/v1/billing/invoices?limite=200', oidc(r));
      const ids = (liste.corps['elements'] as { id: string }[]).map((e) => e.id);
      expect(ids).toEqual(expect.arrayContaining([factureA, factureB]));
      expect((await api('GET', `/api/v1/billing/invoices/${factureB}`, oidc(r))).corps).toHaveProperty('emisePar');
    }
    expect(code(await api('GET', '/api/v1/billing/invoices', oidc('operateur')))).toEqual([403, 'FORBIDDEN']);
    expect(code(await api('GET', '/api/v1/billing/invoices', oidc('support')))).toEqual([403, 'FORBIDDEN']);
    expect(code(await api('GET', '/api/v1/billing/invoices?x=1', oidc('super')))).toEqual([400, 'FILTER_UNKNOWN']);
  });

  it('API-02 : corps invalides → 400 VALIDATION_FAILED ; organisation inconnue → 404 ; mois non clos → 409', async () => {
    const post = (corps: unknown) => api('POST', '/api/v1/billing/invoices', oidc('super'), { corps });
    expect(code(await post({ organisationId: A.organisationId }))).toEqual([400, 'VALIDATION_FAILED']);
    expect(code(await post({ organisationId: A.organisationId, mois: '2026-13' }))).toEqual([400, 'VALIDATION_FAILED']);
    expect(code(await post({ organisationId: A.organisationId, mois: MOIS, extra: 1 }))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    expect(code(await post({ organisationId: '019e0000-0000-7000-8000-000000000000', mois: MOIS }))).toEqual([
      404,
      'ORGANIZATION_NOT_FOUND',
    ]);
    const futur = new Date();
    futur.setUTCMonth(futur.getUTCMonth() + 1);
    expect(code(await post({ organisationId: A.organisationId, mois: futur.toISOString().slice(0, 7) }))).toEqual([
      409,
      'BILLING_PERIOD_OPEN',
    ]);
  });

  it('FIN-02 : 20 factures simultanées par l’API → numéros 3 à 22 uniques et consécutifs', async () => {
    // La création des locataires est séquentielle (isolation sérialisable de la création de jetons) ; la
    // concurrence éprouvée est celle des émissions.
    const ls: Locataire[] = [];
    for (let i = 0; i < 20; i++) ls.push(await b.locataire());
    for (const l of ls) await mesurer(l);
    await b.viderDebit();
    const r = await Promise.all(
      ls.map((l) =>
        b.serveur.app
          .getHttpAdapter()
          .getInstance()
          .inject({
            method: 'POST',
            url: '/api/v1/billing/invoices',
            headers: {
              authorization: `Bearer ${oidc('super')}`,
              'idempotency-key': crypto.randomUUID(),
              'content-type': 'application/json',
            },
            payload: JSON.stringify({ organisationId: l.organisationId, mois: MOIS }),
          }),
      ),
    );
    expect(r.map((x) => x.statusCode)).toEqual(Array<number>(20).fill(201));
    const numeros = r.map((x) => Number(x.json<{ numero: string }>().numero.split('-').at(-1))).sort((x, y) => x - y);
    expect(numeros).toEqual(Array.from({ length: 20 }, (_, i) => i + 3));
    expect(await verifierSerie(b.pool, 'f-mere')).toMatchObject({ documents: 22, dernier: 22, sansTrou: true });
  });

  it('FIN-02 : émission de fin de mois pour tous les locataires mesurés ; la rejouer n’émet rien de plus', async () => {
    const C = await b.locataire();
    await mesurer(C);
    const un = await api('POST', '/api/v1/billing/invoices/actions/emit-month', oidc('super'), {
      corps: { mois: MOIS },
    });
    expect(un.statut, JSON.stringify(un.corps)).toBe(200);
    expect(un.corps['emises']).toHaveLength(1);
    expect((un.corps['dejaEmises'] as unknown[]).length).toBeGreaterThanOrEqual(22);
    expect(un.corps['refusees']).toEqual([]);
    const deux = await api('POST', '/api/v1/billing/invoices/actions/emit-month', oidc('super'), {
      corps: { mois: MOIS },
    });
    expect(deux.corps['emises']).toEqual([]);
    expect((await verifierSerie(b.pool, 'f-mere')).sansTrou).toBe(true);
    expect(
      code(
        await api('POST', '/api/v1/billing/invoices/actions/emit-month', oidc('auditeur'), { corps: { mois: MOIS } }),
      ),
    ).toEqual([403, 'FORBIDDEN']);
  });

  it('FIN-02, FIN-04 : avoir et paiements par l’API ; erreurs de saisie ; le locataire voit le solde mais ne peut rien écrire', async () => {
    const av = await api('POST', `/api/v1/billing/invoices/${factureA}/credit-notes`, oidc('super'), {
      corps: { motif: 'remise commerciale', lignes: [{ libelle: 'remise', montantHt: 1000 }] },
    });
    expect(av.statut, JSON.stringify(av.corps)).toBe(201);
    expect(av.corps).toMatchObject({ totalHt: 1000, totalTaxes: 180, totalTtc: 1180 });
    expect(String(av.corps['numero'])).toMatch(/^AVO-MERE-000001$/);
    expect(
      code(
        await api('POST', `/api/v1/billing/invoices/${factureA}/credit-notes`, oidc('super'), {
          corps: { motif: 'x', lignes: [{ libelle: 'x', montantHt: 99_999 }] },
        }),
      ),
    ).toEqual([409, 'CREDIT_EXCEEDS_INVOICE']);
    expect(
      code(
        await api('POST', `/api/v1/billing/invoices/${factureA}/credit-notes`, oidc('super'), {
          corps: { motif: 'x' },
        }),
      ),
    ).toEqual([400, 'VALIDATION_FAILED']);
    const pay = await api('POST', `/api/v1/billing/invoices/${factureA}/payments`, oidc('super'), {
      corps: { montant: 7847, mode: 'virement', reference: 'VIR-42', recuLe: '2026-12-10' },
    });
    expect(pay.statut, JSON.stringify(pay.corps)).toBe(201);
    expect(pay.corps['solde']).toBe(0);
    expect(
      code(
        await api('POST', `/api/v1/billing/invoices/${factureA}/payments`, oidc('super'), {
          corps: { montant: 1, mode: 'virement', reference: 'VIR-43', recuLe: '2026-12-10' },
        }),
      ),
    ).toEqual([409, 'PAYMENT_EXCEEDS_BALANCE']);
    expect(
      code(
        await api('POST', `/api/v1/billing/invoices/${factureA}/payments`, oidc('super'), {
          corps: { montant: 1, mode: 'carte', reference: 'x', recuLe: '2026-12-10' },
        }),
      ),
    ).toEqual([400, 'VALIDATION_FAILED']);
    expect((await api('POST', `/api/v1/billing/invoices/${factureA}/payments`, A.jeton, { corps: {} })).statut).toBe(
      401,
    );
    expect(
      (
        await api('POST', `/api/v1/billing/invoices/${factureA}/credit-notes`, oidc('auditeur'), {
          corps: { motif: 'x', total: true },
        })
      ).statut,
    ).toBe(403);
    const vue = await api('GET', `/api/v1/billing/invoices/${factureA}`, lecteurA);
    expect(vue.corps).toMatchObject({ statut: 'payee', solde: 0, credite: 1180, paye: 7847 });
    const id = (vue.corps['paiements'] as { id: string }[])[0]?.id ?? '';
    const an = await api('POST', `/api/v1/billing/payments/${id}/actions/cancel`, oidc('super'), {
      corps: { motif: 'erreur de saisie' },
    });
    expect(an.statut, JSON.stringify(an.corps)).toBe(200);
    expect((await api('GET', `/api/v1/billing/invoices/${factureA}`, lecteurA)).corps).toMatchObject({
      statut: 'impayee',
      solde: 7847,
    });
    expect(
      code(
        await api('POST', `/api/v1/billing/payments/${id}/actions/cancel`, oidc('super'), { corps: { motif: 'bis' } }),
      ),
    ).toEqual([409, 'PAYMENT_ALREADY_CANCELLED']);
  });

  it('FIN-03 : le lancement des relances est réservé au super-administrateur ; le locataire ne voit que ses relances', async () => {
    expect(code(await api('POST', '/api/v1/billing/reminders/actions/run', oidc('auditeur'), { corps: {} }))).toEqual([
      403,
      'FORBIDDEN',
    ]);
    const run = await api('POST', '/api/v1/billing/reminders/actions/run', oidc('super'), { corps: {} });
    expect(run.statut, JSON.stringify(run.corps)).toBe(200);
    // Les échéances sont dans 30 jours : aucune étape n'est due.
    expect(run.corps['enregistrees']).toEqual([]);
    expect((await api('GET', '/api/v1/billing/reminders', lecteurA)).corps['elements']).toEqual([]);
  });
});

describe('FIN-06 — export comptable et rapport', () => {
  it('FIN-06 : l’export CSV est réservé à la plateforme (lecture) ; paramètres obligatoires ; type et disposition de fichier', async () => {
    const du = new Date(Date.now() - 86_400_000).toISOString();
    const au = new Date(Date.now() + 86_400_000).toISOString();
    const r = await api('GET', `/api/v1/billing/exports/accounting?du=${du}&au=${au}`, oidc('auditeur'));
    expect(r.statut).toBe(200);
    expect(String(r.entetes['content-type'])).toContain('text/csv');
    expect(String(r.entetes['content-disposition'])).toContain('export-comptable.csv');
    expect(code(await api('GET', `/api/v1/billing/exports/accounting?du=${du}&au=${au}`, oidc('operateur')))).toEqual([
      403,
      'FORBIDDEN',
    ]);
    expect((await api('GET', `/api/v1/billing/exports/accounting?du=${du}&au=${au}`, lecteurA)).statut).toBe(401);
    expect(code(await api('GET', '/api/v1/billing/exports/accounting?du=hier', oidc('auditeur')))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    expect(
      code(await api('GET', `/api/v1/billing/exports/accounting?du=${du}&au=${au}&z=1`, oidc('auditeur'))),
    ).toEqual([400, 'FILTER_UNKNOWN']);
  });
});

describe('FIN-05, FIN-06 — modèle de coûts et rapport de rentabilité par l’API', () => {
  const modele = {
    effetMois: '2020-01',
    devise: 'XOF',
    libelle: 'Modèle d’essai (API)',
    lignes: [
      {
        categorie: 'energie',
        libelle: 'Électricité',
        montantMensuel: 6000,
        nature: 'variable',
        cleRepartition: 'memoire',
      },
      {
        categorie: 'personnel',
        libelle: 'Exploitation',
        montantMensuel: 2000,
        nature: 'fixe',
        cleRepartition: 'egale',
      },
    ],
  };
  it('FIN-05 : sans modèle publié, le rapport est refusé (409) ; publication réservée au super-administrateur, idempotente, version 1', async () => {
    const q = `/api/v1/billing/reports/profitability?mois=${MOIS}`;
    expect(code(await api('GET', q, oidc('auditeur')))).toEqual([409, 'COST_MODEL_MISSING']);
    for (const r of ['auditeur', 'operateur', 'support'] as const)
      expect(code(await api('POST', '/api/v1/billing/cost-models', oidc(r), { corps: modele })), r).toEqual([
        403,
        'FORBIDDEN',
      ]);
    expect((await api('POST', '/api/v1/billing/cost-models', lecteurA, { corps: modele })).statut).toBe(401);
    const cle = crypto.randomUUID();
    const r1 = await api('POST', '/api/v1/billing/cost-models', oidc('super'), { corps: modele, cle });
    expect(r1.statut, JSON.stringify(r1.corps)).toBe(201);
    expect(r1.corps['version']).toBe(1);
    const r2 = await api('POST', '/api/v1/billing/cost-models', oidc('super'), { corps: modele, cle });
    expect([r2.statut, r2.entetes['idempotent-replayed']]).toEqual([201, 'true']);
    expect(
      code(await api('POST', '/api/v1/billing/cost-models', oidc('super'), { corps: { ...modele, lignes: [] } })),
    ).toEqual([400, 'VALIDATION_FAILED']);
    const liste = await api('GET', '/api/v1/billing/cost-models', oidc('auditeur'));
    expect((liste.corps['elements'] as unknown[]).length).toBe(1);
    expect(code(await api('GET', '/api/v1/billing/cost-models', oidc('operateur')))).toEqual([403, 'FORBIDDEN']);
    expect((await api('GET', '/api/v1/billing/cost-models', lecteurA)).statut).toBe(401);
  });

  it('FIN-05, FIN-06 : le rapport est réservé à la plateforme (lecture) ; JSON et CSV ; paramètres validés ; un locataire n’y a pas accès', async () => {
    const q = `/api/v1/billing/reports/profitability?mois=${MOIS}`;
    const r = await api('GET', q, oidc('auditeur'));
    expect(r.statut, JSON.stringify(r.corps)).toBe(200);
    expect(r.corps).toMatchObject({ mois: MOIS, devise: 'XOF', coutsModele: 8000, coutsFixes: 2000, nonReparti: 0 });
    expect((r.corps['locatairesFactures'] as number) >= 2).toBe(true);
    expect((r.corps['parLocataire'] as { cout: number }[]).reduce((s, t) => s + t.cout, 0)).toBe(8000);
    const csv = await api('GET', `${q}&format=csv`, oidc('super'));
    expect(csv.statut).toBe(200);
    expect(String(csv.entetes['content-type'])).toContain('text/csv');
    expect(String(csv.entetes['content-disposition'])).toContain(`rentabilite-${MOIS}.csv`);
    expect(code(await api('GET', q, oidc('operateur')))).toEqual([403, 'FORBIDDEN']);
    expect(code(await api('GET', q, oidc('support')))).toEqual([403, 'FORBIDDEN']);
    expect((await api('GET', q, lecteurA)).statut).toBe(401);
    expect((await api('GET', q, undefined)).statut).toBe(401);
    expect(code(await api('GET', '/api/v1/billing/reports/profitability', oidc('auditeur')))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    expect(code(await api('GET', `${q}&format=xml`, oidc('auditeur')))).toEqual([400, 'VALIDATION_FAILED']);
    expect(code(await api('GET', `${q}&z=1`, oidc('auditeur')))).toEqual([400, 'FILTER_UNKNOWN']);
  });
});
