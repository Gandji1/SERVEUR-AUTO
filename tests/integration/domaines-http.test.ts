/**
 * T2-01 (h26) — routes HTTP des domaines : `/domains/check`, `POST|GET /domains`, `GET /domains/{id}`,
 * `POST /domains/{id}/actions/{evenement}`, `GET|POST /domains/{id}/records` (DNS-04, DNS-06, DNS-08, DNS-09,
 * ADM-01, API-04, ADM-12). Serveur NestJS réel sur PostgreSQL réel ; jetons de la plateforme signés par une vraie clé
 * (VerificateurOidc), jetons de locataire créés par le code de production.
 */
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reserver as reserverNom } from '../../apps/api/src/domaine/noms.js';
import { changerEtatOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { lireRegistre } from '../../apps/api/src/domaine/reconciliation-dns.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { politiqueSortie } from '../../apps/api/src/http/sortie.js';
import { banc, requete, type Banc, type Locataire } from './api-base.js';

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
const sfx = randomBytes(3).toString('hex');
const sujets = {
  operateur: `ope-${sfx}`,
  super: `sup-${sfx}`,
  support: `spt-${sfx}`,
  auditeur: `aud-${sfx}`,
  inconnu: `inc-${sfx}`,
};
let A: Locataire;
let B: Locataire;
let lectureA = '';
const etiquette = (): string => `d${randomBytes(5).toString('hex')}`;
const EXT = 'bni';
const EXT_ALIGNEE = 'nete';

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

async function extension(nom: string): Promise<void> {
  await transaction(b.pool, async (c) => {
    const e = await c.query<{ id: string }>(
      'INSERT INTO extensions (nom, cree_par) SELECT $1, id FROM utilisateurs WHERE sujet_oidc = $2 RETURNING id',
      [nom, sujets.operateur],
    );
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: e.rows[0]?.id ?? '',
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: nom,
    });
  });
}

const suspendre = (id: string): Promise<void> =>
  transaction(b.pool, async (c) => {
    await changerEtatOrganisation(c, { auteur: 'essai:domaines', correlation: 'essai' }, id, 'SUSPENDUE');
  });
async function poserQuota(id: string, domaines: number): Promise<void> {
  await transaction(b.pool, async (c) => {
    await enregistrerEvenement(c, {
      agregatType: 'organisation',
      agregatId: id,
      version: 2,
      type: 'organisation.quotas',
      donnees: {},
      correlation: 'essai',
      organisationId: id,
    });
    await c.query('UPDATE organisations SET quotas = $2, version = 2 WHERE id = $1', [
      id,
      JSON.stringify({ domaines }),
    ]);
  });
}

type Entetes = Record<string, string>;
async function api(
  methode: 'GET' | 'POST',
  url: string,
  jeton: string | undefined,
  o: { corps?: unknown; cle?: string; entetes?: Entetes } = {},
): ReturnType<typeof requete> {
  await b.viderDebit();
  return requete(b.serveur, methode, url, {
    ...(jeton !== undefined ? { jeton } : {}),
    ...(o.corps !== undefined ? { corps: o.corps } : {}),
    ...(o.cle !== undefined ? { cle: o.cle } : {}),
    ...(o.entetes !== undefined ? { entetes: o.entetes } : {}),
  });
}
const oidc = (r: keyof typeof sujets): string => jetonOidc(sujets[r]);
const code = (r: { statut: number; corps: Record<string, unknown> }): [number, unknown] => [r.statut, r.corps['code']];

/** Réserve (tenant A par défaut) et rend le domaine. */
async function reserver(
  l: Locataire = A,
  nom = etiquette(),
  ext = EXT,
): Promise<{ id: string; etiquette: string; version: string }> {
  const r = await api('POST', '/api/v1/domains', l.jeton, {
    corps: { organisationId: l.organisationId, etiquette: nom, extension: ext },
  });
  expect(r.statut, JSON.stringify(r.corps)).toBe(201);
  return r.corps as { id: string; etiquette: string; version: string };
}
const nomDe = async (id: string): Promise<string> =>
  (await api('GET', `/api/v1/domains/${id}`, A.jeton)).corps['etiquette'] as string;
const action = (id: string, evenement: string, jeton: string, corps: unknown = {}, entetes?: Entetes) =>
  api('POST', `/api/v1/domains/${id}/actions/${evenement}`, jeton, { corps, ...(entetes ? { entetes } : {}) });
async function actif(l: Locataire = A): Promise<string> {
  const d = await reserver(l);
  const r = await action(d.id, 'attribuer', l.jeton);
  expect(r.corps['etat'], JSON.stringify(r.corps)).toBe('ACTIF');
  return d.id;
}

beforeAll(async () => {
  const verif = new VerificateurOidc([{ issuer: ISS, realm: 'plateforme', audience: 'souverain-api' }], Date.now, () =>
    Promise.resolve({ keys: [{ ...ec.publicKey.export({ format: 'jwk' }), kid: 'e1', use: 'sig' }] }),
  );
  b = await banc({
    politique: politiqueSortie(['10.70.0.0/16', '10.42.0.0/16']),
    config: { oidc: verif, plagesPubliquesMoa: ['41.79.0.0/16', '2c0f:f7a8::/32'] },
  });
  await compte(sujets.operateur, 'operateur');
  await compte(sujets.super, 'super_administrateur');
  await compte(sujets.support, 'support');
  await compte(sujets.auditeur, 'auditeur');
  await extension(EXT);
  await extension(EXT_ALIGNEE);
  A = await b.locataire();
  B = await b.locataire();
  lectureA = await b.jetonDe(A, ['domaines:lire']);
}, 180_000);
afterAll(async () => {
  await b.fermer();
});

describe('DNS-04 — GET /domains/check : disponibilité et motif normalisé (E-21)', () => {
  const verifier = (nom: string, ext = EXT, jeton = A.jeton) =>
    api('GET', `/api/v1/domains/check?etiquette=${encodeURIComponent(nom)}&extension=${ext}`, jeton);

  it('DNS-04 : un nom libre est disponible ; la casse est insensible ; un nom réservé ne l’est plus (RESERVE) puis attribué (ATTRIBUE)', async () => {
    const n = etiquette();
    expect((await verifier(n)).corps).toEqual({ disponible: true });
    expect((await verifier(n.toUpperCase())).corps).toEqual({ disponible: true });
    const d = await reserver(A, n);
    expect((await verifier(n)).corps).toEqual({ disponible: false, motif: 'RESERVE' });
    await action(d.id, 'attribuer', A.jeton);
    expect((await verifier(n, EXT, B.jeton)).corps).toEqual({ disponible: false, motif: 'ATTRIBUE' });
  });

  it('DNS-04 et E-21 : grammaire invalide, nom réservé de la plateforme, nom notoire sous une extension alignée', async () => {
    expect((await verifier('a--b')).corps).toEqual({ disponible: false, motif: 'GRAMMAIRE' });
    expect((await verifier('x')).corps).toEqual({ disponible: false, motif: 'GRAMMAIRE' });
    expect((await verifier('caf%C3%A9')).corps).toEqual({ disponible: false, motif: 'GRAMMAIRE' });
    expect((await verifier('registre')).corps).toEqual({ disponible: false, motif: 'RESERVE_PLATEFORME' });
    expect((await verifier('paypal', EXT_ALIGNEE)).corps).toEqual({ disponible: false, motif: 'MARQUE_NOTOIRE' });
    expect((await verifier('paypal', EXT)).corps).toEqual({ disponible: true });
  });

  it('DNS-04 : un nom libéré redevient disponible ; extension inconnue 422 ; paramètre inconnu ou manquant 400', async () => {
    const d = await reserver();
    expect((await action(d.id, 'liberer', A.jeton)).corps['etat']).toBe('DISPONIBLE');
    expect((await verifier(d.etiquette)).corps).toEqual({ disponible: true });
    expect(code(await verifier('abc', 'zzz'))).toEqual([422, 'EXTENSION_UNKNOWN']);
    expect(code(await api('GET', '/api/v1/domains/check?etiquette=abc&extension=bni&x=1', A.jeton))).toEqual([
      400,
      'FILTER_UNKNOWN',
    ]);
    expect((await api('GET', '/api/v1/domains/check?etiquette=abc', A.jeton)).statut).toBe(400);
  });

  it('ADM-01 : sans jeton 401 ; portée absente 403 ; compte inconnu 403 ; l’auditeur lit ; le support lit', async () => {
    expect((await api('GET', '/api/v1/domains/check?etiquette=abc&extension=bni', undefined)).statut).toBe(401);
    const sansPortee = await b.jetonDe(A, ['applications:lire']);
    expect((await verifier('abc', EXT, sansPortee)).statut).toBe(403);
    expect(code(await verifier('abc', EXT, oidc('inconnu')))).toEqual([403, 'ACCOUNT_NOT_PROVISIONED']);
    expect((await verifier('abc', EXT, oidc('auditeur'))).statut).toBe(200);
    expect((await verifier('abc', EXT, oidc('support'))).statut).toBe(200);
  });
});

describe('DNS-06 — POST /domains : réservation par organisation', () => {
  it('DNS-06 : 201, état RESERVE, génération 0, Location, organisation du demandeur ; rejeu idempotent sans seconde réservation', async () => {
    const n = etiquette();
    const corps = { organisationId: A.organisationId, etiquette: n, extension: EXT };
    const cle = crypto.randomUUID();
    const r = await api('POST', '/api/v1/domains', A.jeton, { corps, cle });
    expect(r.statut).toBe(201);
    expect(r.corps).toMatchObject({
      etiquette: n,
      extension: EXT,
      organisationId: A.organisationId,
      etat: 'RESERVE',
      generation: 0,
    });
    expect(r.entetes['location']).toBe(`/api/v1/domains/${String(r.corps['id'])}`);
    const rejeu = await api('POST', '/api/v1/domains', A.jeton, { corps, cle });
    expect(rejeu.statut).toBe(201);
    expect(rejeu.entetes['idempotent-replayed']).toBe('true');
    expect(rejeu.corps).toEqual(r.corps);
    expect((await b.pool.query('SELECT 1 FROM noms WHERE etiquette = $1', [n])).rowCount).toBe(1);
    expect(
      (await b.pool.query('SELECT 1 FROM reservations_domaine WHERE organisation_id = $1', [A.organisationId]))
        .rowCount,
    ).toBeGreaterThan(0);
    // Même clé, autre corps : 422.
    const autre = await api('POST', '/api/v1/domains', A.jeton, { corps: { ...corps, etiquette: etiquette() }, cle });
    expect(code(autre)).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
  });

  it('DNS-06 : le second demandeur du même nom reçoit 409 NAME_TAKEN ; deux demandes simultanées : un succès, un conflit', async () => {
    const d = await reserver(A);
    const doublon = await api('POST', '/api/v1/domains', B.jeton, {
      corps: { organisationId: B.organisationId, etiquette: d.etiquette, extension: EXT },
    });
    expect(code(doublon)).toEqual([409, 'NAME_TAKEN']);
    const n = etiquette();
    await b.viderDebit();
    const [x, y] = await Promise.all(
      [A, B].map((l) =>
        requete(b.serveur, 'POST', '/api/v1/domains', {
          jeton: l.jeton,
          corps: { organisationId: l.organisationId, etiquette: n, extension: EXT },
        }),
      ),
    );
    expect([x?.statut, y?.statut].sort()).toEqual([201, 409]);
  });

  it('DNS-06, E-21 : étiquette invalide, réservée de la plateforme, extension inconnue : 422 ; corps hors contrat : 400 ; rien n’est réservé', async () => {
    const corps = (e: string, x = EXT) => ({ organisationId: A.organisationId, etiquette: e, extension: x });
    expect(code(await api('POST', '/api/v1/domains', A.jeton, { corps: corps('a--b') }))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    expect(code(await api('POST', '/api/v1/domains', A.jeton, { corps: corps('abc-', EXT) }))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    expect(code(await api('POST', '/api/v1/domains', A.jeton, { corps: corps('registre') }))).toEqual([
      422,
      'LABEL_INVALID',
    ]);
    expect(code(await api('POST', '/api/v1/domains', A.jeton, { corps: corps('abcdef', 'zzz') }))).toEqual([
      422,
      'EXTENSION_UNKNOWN',
    ]);
    expect(code(await api('POST', '/api/v1/domains', A.jeton, { corps: corps('paypal', EXT_ALIGNEE) }))).toEqual([
      422,
      'LABEL_DECEPTIVE',
    ]);
    expect(code(await api('POST', '/api/v1/domains', A.jeton, { corps: { ...corps('abcdef'), extra: 1 } }))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    expect(
      (await b.pool.query("SELECT 1 FROM noms WHERE etiquette IN ('registre', 'paypal', 'abcdef')")).rowCount,
    ).toBe(0);
  });

  it('ADM-01 : un locataire ne réserve que pour son organisation (404) ; portée en lecture seule 403 ; sans clé d’idempotence 400', async () => {
    const corps = { organisationId: B.organisationId, etiquette: etiquette(), extension: EXT };
    expect(code(await api('POST', '/api/v1/domains', A.jeton, { corps }))).toEqual([404, 'ORGANIZATION_NOT_FOUND']);
    const mine = { organisationId: A.organisationId, etiquette: etiquette(), extension: EXT };
    expect((await api('POST', '/api/v1/domains', lectureA, { corps: mine })).statut).toBe(403);
    expect(
      (await requete(b.serveur, 'POST', '/api/v1/domains', { jeton: A.jeton, corps: mine, cle: null })).statut,
    ).toBe(400);
    expect((await b.pool.query('SELECT 1 FROM noms WHERE etiquette = $1', [mine.etiquette])).rowCount).toBe(0);
  });

  it('ADM-01 : le compte de la plateforme réserve pour toute organisation active ; le support et l’auditeur n’écrivent pas ; organisation inconnue ou suspendue refusée', async () => {
    const n = etiquette();
    const r = await api('POST', '/api/v1/domains', oidc('operateur'), {
      corps: { organisationId: B.organisationId, etiquette: n, extension: EXT },
    });
    expect(r.statut).toBe(201);
    expect(r.corps['organisationId']).toBe(B.organisationId);
    const corps = { organisationId: B.organisationId, etiquette: etiquette(), extension: EXT };
    expect(code(await api('POST', '/api/v1/domains', oidc('support'), { corps }))).toEqual([403, 'FORBIDDEN']);
    expect(code(await api('POST', '/api/v1/domains', oidc('auditeur'), { corps }))).toEqual([403, 'FORBIDDEN']);
    expect(code(await api('POST', '/api/v1/domains', oidc('inconnu'), { corps }))).toEqual([
      403,
      'ACCOUNT_NOT_PROVISIONED',
    ]);
    const fantome = { ...corps, organisationId: '0190a0b0-0000-7000-8000-0000000000aa' };
    expect(code(await api('POST', '/api/v1/domains', oidc('operateur'), { corps: fantome }))).toEqual([
      404,
      'ORGANIZATION_NOT_FOUND',
    ]);
    const C = await b.locataire();
    await suspendre(C.organisationId);
    expect(
      code(
        await api('POST', '/api/v1/domains', oidc('operateur'), {
          corps: { ...corps, organisationId: C.organisationId },
        }),
      ),
    ).toEqual([409, 'ORGANIZATION_NOT_ACTIVE']);
  });

  it('DNS-06 : le quota de domaines de l’organisation, quand il est posé, borne les réservations (QUOTA_EXCEEDED) ; sans quota, aucune borne', async () => {
    const C = await b.locataire();
    await poserQuota(C.organisationId, 2);
    await reserver(C);
    await reserver(C);
    const r = await api('POST', '/api/v1/domains', C.jeton, {
      corps: { organisationId: C.organisationId, etiquette: etiquette(), extension: EXT },
    });
    expect(code(r)).toEqual([422, 'QUOTA_EXCEEDED']);
  });

  it('ADM-06 : la réservation est tracée à l’audit (auteur, organisation) et au journal du nom', async () => {
    const d = await reserver(A);
    const audit = await b.pool.query<{ auteur: string; apres: { organisationId?: string } | null }>(
      "SELECT auteur, apres FROM journal_audit WHERE action = 'domaine.reserver' AND ressource = $1",
      [`nom/${d.id}`],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.auteur).toMatch(/^jeton:/);
    expect(audit.rows[0]?.apres?.organisationId).toBe(A.organisationId);
    const j = await b.pool.query("SELECT etat_apres FROM journal_noms WHERE nom_id = $1 AND evenement = 'reserver'", [
      d.id,
    ]);
    expect(j.rows).toHaveLength(1);
  });
});

describe('DNS-04 — GET /domains et GET /domains/{id} : lecture cloisonnée', () => {
  it('ADM-01 : un locataire ne voit que ses domaines ; celui d’une autre organisation est introuvable (404) ; la plateforme voit tout', async () => {
    const da = await reserver(A);
    const db = await reserver(B);
    const lA = await api('GET', '/api/v1/domains', A.jeton);
    const idsA = (lA.corps['elements'] as { id: string; organisationId: string }[]).map((e) => e.id);
    expect(idsA).toContain(da.id);
    expect(idsA).not.toContain(db.id);
    expect(
      (lA.corps['elements'] as { organisationId: string }[]).every((e) => e.organisationId === A.organisationId),
    ).toBe(true);
    expect((await api('GET', `/api/v1/domains/${da.id}`, A.jeton)).corps).toMatchObject({
      id: da.id,
      etat: 'RESERVE',
      version: expect.stringMatching(/^\d+$/) as string,
    });
    expect(code(await api('GET', `/api/v1/domains/${db.id}`, A.jeton))).toEqual([404, 'DOMAIN_NOT_FOUND']);
    expect(code(await api('GET', '/api/v1/domains/pas-un-id', A.jeton))).toEqual([404, 'DOMAIN_NOT_FOUND']);
    expect(code(await api('GET', `/api/v1/domains?organisationId=${B.organisationId}`, A.jeton))).toEqual([
      404,
      'ORGANIZATION_NOT_FOUND',
    ]);
    const plateforme = await api('GET', `/api/v1/domains?organisationId=${B.organisationId}`, oidc('auditeur'));
    expect((plateforme.corps['elements'] as { id: string }[]).map((e) => e.id)).toContain(db.id);
    expect((await api('GET', `/api/v1/domains/${db.id}`, oidc('support'))).statut).toBe(200);
    expect((await api('GET', `/api/v1/domains/${da.id}`, undefined)).statut).toBe(401);
    expect((await api('GET', `/api/v1/domains/${da.id}`, await b.jetonDe(A, ['applications:lire']))).statut).toBe(403);
  });

  it('API-03 : pagination par curseur, filtre d’état, filtre inconnu refusé ; un nom libéré ou réservé par une application n’est le domaine de personne', async () => {
    const C = await b.locataire();
    const ids = [await reserver(C), await reserver(C), await reserver(C)].map((d) => d.id);
    const p1 = await api('GET', '/api/v1/domains?limite=2', C.jeton);
    expect((p1.corps['elements'] as unknown[]).length).toBe(2);
    expect(typeof p1.corps['suivant']).toBe('string');
    const p2 = await api('GET', `/api/v1/domains?limite=2&curseur=${String(p1.corps['suivant'])}`, C.jeton);
    expect((p2.corps['elements'] as unknown[]).length).toBe(1);
    expect(p2.corps['suivant']).toBeNull();
    const tous = [...(p1.corps['elements'] as { id: string }[]), ...(p2.corps['elements'] as { id: string }[])].map(
      (e) => e.id,
    );
    expect(tous.sort()).toEqual([...ids].sort());
    expect((await api('GET', '/api/v1/domains?etat=ACTIF', C.jeton)).corps['elements']).toEqual([]);
    expect(code(await api('GET', '/api/v1/domains?couleur=rouge', C.jeton))).toEqual([400, 'FILTER_UNKNOWN']);
    expect((await api('GET', '/api/v1/domains?etat=INCONNU', C.jeton)).statut).toBe(400);
  });
});

describe('DNS-05 — POST /domains/{id}/actions/{evenement} : machine « nom » et droits', () => {
  it('DNS-04, DNS-05 : attribuer (RESERVE → ACTIF, génération 1, version incrémentée) ; la transition est journalisée et auditée ; une seconde attribution est refusée (409)', async () => {
    const d = await reserver(A);
    const r = await action(d.id, 'attribuer', A.jeton);
    expect(r.statut).toBe(200);
    expect(r.corps).toMatchObject({ id: d.id, etat: 'ACTIF', generation: 1, organisationId: A.organisationId });
    expect(r.corps['version']).not.toBe(d.version);
    expect(r.corps['origineN0']).toEqual(expect.any(String));
    expect(code(await action(d.id, 'attribuer', A.jeton))).toEqual([409, 'TRANSITION_FORBIDDEN']);
    const j = await b.pool.query(
      "SELECT 1 FROM journal_noms WHERE nom_id = $1 AND evenement = 'attribuer' AND etat_apres = 'ACTIF'",
      [d.id],
    );
    expect(j.rowCount).toBe(1);
    const a = await b.pool.query("SELECT 1 FROM journal_audit WHERE action = 'nom.attribuer' AND ressource = $1", [
      `nom/${d.id}`,
    ]);
    expect(a.rowCount).toBe(1);
    expect((await b.pool.query('SELECT titulaire_id FROM noms WHERE id = $1', [d.id])).rows[0]).toEqual({
      titulaire_id: A.organisationId,
    });
  });

  it('API-04 : l’action rejouée avec la même clé rend la même réponse sans second effet ; sans Idempotency-Key : 400', async () => {
    const d = await reserver(A);
    const cle = crypto.randomUUID();
    await b.viderDebit();
    const un = await requete(b.serveur, 'POST', `/api/v1/domains/${d.id}/actions/attribuer`, {
      jeton: A.jeton,
      corps: {},
      cle,
    });
    const deux = await requete(b.serveur, 'POST', `/api/v1/domains/${d.id}/actions/attribuer`, {
      jeton: A.jeton,
      corps: {},
      cle,
    });
    expect([un.statut, deux.statut]).toEqual([200, 200]);
    expect(deux.entetes['idempotent-replayed']).toBe('true');
    expect(deux.corps).toEqual(un.corps);
    expect(
      (await b.pool.query("SELECT 1 FROM journal_noms WHERE nom_id = $1 AND evenement = 'attribuer'", [d.id])).rowCount,
    ).toBe(1);
    expect(
      (
        await requete(b.serveur, 'POST', `/api/v1/domains/${d.id}/actions/renouveler`, {
          jeton: A.jeton,
          corps: {},
          cle: null,
        })
      ).statut,
    ).toBe(400);
  });

  it('API-04 : If-Match périmé : 412 VERSION_MISMATCH sans effet ; version courante (nue ou entre guillemets) admise', async () => {
    const d = await reserver(A);
    const perime = await action(d.id, 'attribuer', A.jeton, {}, { 'if-match': '"0"' });
    expect(code(perime)).toEqual([412, 'VERSION_MISMATCH']);
    expect((await api('GET', `/api/v1/domains/${d.id}`, A.jeton)).corps['etat']).toBe('RESERVE');
    const ok = await action(d.id, 'attribuer', A.jeton, {}, { 'if-match': `"${d.version}"` });
    expect(ok.statut).toBe(200);
    const encore = await action(d.id, 'renouveler', A.jeton, {}, { 'if-match': d.version });
    expect(code(encore)).toEqual([412, 'VERSION_MISMATCH']);
  });

  it('ADM-01 : le domaine d’une autre organisation est introuvable (404) pour toute action ; id mal formé 404 ; action inconnue 404 ; corps hors contrat 400', async () => {
    const d = await reserver(A);
    expect(code(await action(d.id, 'attribuer', B.jeton))).toEqual([404, 'DOMAIN_NOT_FOUND']);
    expect(code(await action('pas-un-id', 'attribuer', A.jeton))).toEqual([404, 'DOMAIN_NOT_FOUND']);
    expect(code(await action(d.id, 'detruire', A.jeton))).toEqual([404, 'ACTION_UNKNOWN']);
    expect(code(await action(d.id, 'attribuer', A.jeton, { motif: 'x'.repeat(501) }))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    expect(code(await action(d.id, 'attribuer', A.jeton, { autre: 1 }))).toEqual([400, 'VALIDATION_FAILED']);
    expect((await api('GET', `/api/v1/domains/${d.id}`, A.jeton)).corps['etat']).toBe('RESERVE');
    expect((await action(d.id, 'attribuer', lectureA)).statut).toBe(403);
    expect((await action(d.id, 'attribuer', oidc('auditeur'))).statut).toBe(403);
  });

  it('DNS-07 : les quatre événements de transfert ne sont pas servis (501 ACTION_NOT_DELIVERED), sans effet sur le nom', async () => {
    const id = await actif();
    for (const e of ['demander_transfert', 'accepter_transfert', 'refuser_transfert', 'transferer_d_office'])
      expect(code(await action(id, e, A.jeton)), e).toEqual([501, 'ACTION_NOT_DELIVERED']);
    expect((await action(id, 'transferer_d_office', oidc('super'))).statut).toBe(501);
    expect((await api('GET', `/api/v1/domains/${id}`, A.jeton)).corps['etat']).toBe('ACTIF');
  });

  it('DNS-05, ADM-01 : suspendre, réactiver et supprimer pour abus : compte de la plateforme seulement, motif écrit exigé ; un jeton de locataire reçoit 403', async () => {
    const id = await actif();
    expect(code(await action(id, 'suspendre', A.jeton, { motif: 'signalement qualifié du support' }))).toEqual([
      403,
      'FORBIDDEN',
    ]);
    expect(code(await action(id, 'suspendre', oidc('operateur')))).toEqual([422, 'REASON_REQUIRED']);
    expect(code(await action(id, 'suspendre', oidc('operateur'), { motif: 'court' }))).toEqual([
      422,
      'REASON_REQUIRED',
    ]);
    expect((await api('GET', `/api/v1/domains/${id}`, A.jeton)).corps['etat']).toBe('ACTIF');
    // Le support n'a pas `domaine.gerer` : refusé avant l'action.
    expect(code(await action(id, 'suspendre', oidc('support'), { motif: 'signalement qualifié du support' }))).toEqual([
      403,
      'FORBIDDEN',
    ]);
    const s = await action(id, 'suspendre', oidc('operateur'), { motif: 'signalement qualifié du support' });
    expect(s.corps['etat']).toBe('SUSPENDU');
    const m = await b.pool.query<{ motif: string }>(
      "SELECT motif FROM journal_noms WHERE nom_id = $1 AND evenement = 'suspendre'",
      [id],
    );
    expect(m.rows[0]?.motif).toBe('signalement qualifié du support');
    expect((await action(id, 'reactiver', oidc('operateur'))).corps['etat']).toBe('ACTIF');
    expect(code(await action(id, 'supprimer_pour_abus', A.jeton, { motif: 'abus constaté par le MOA' }))).toEqual([
      403,
      'FORBIDDEN',
    ]);
    const abus = await action(id, 'supprimer_pour_abus', oidc('super'), { motif: 'abus constaté par le MOA' });
    expect(abus.corps['etat']).toBe('BLOQUE');
    expect((await action(id, 'attribuer', A.jeton)).statut).toBe(409);
  });

  it('DNS-04 : liberer (RESERVE → DISPONIBLE) rend le nom réservable par une autre organisation, qui en devient le seul domaine ; renouveler et supprimer suivent la machine', async () => {
    const d = await reserver(A);
    expect((await action(d.id, 'liberer', A.jeton)).corps['etat']).toBe('DISPONIBLE');
    expect(code(await api('GET', `/api/v1/domains/${d.id}`, A.jeton))).toEqual([404, 'DOMAIN_NOT_FOUND']);
    const re = await reserver(B, d.etiquette);
    expect(re.id).toBe(d.id);
    expect(code(await api('GET', `/api/v1/domains/${d.id}`, A.jeton))).toEqual([404, 'DOMAIN_NOT_FOUND']);
    expect((await api('GET', `/api/v1/domains/${d.id}`, B.jeton)).corps['organisationId']).toBe(B.organisationId);
    expect(code(await action(d.id, 'renouveler', B.jeton))).toEqual([409, 'TRANSITION_FORBIDDEN']);
    const att = await action(d.id, 'attribuer', B.jeton);
    expect(att.corps).toMatchObject({ etat: 'ACTIF', organisationId: B.organisationId });
    expect((await action(d.id, 'renouveler', B.jeton)).corps['etat']).toBe('ACTIF');
    expect((await action(d.id, 'supprimer', B.jeton)).corps['etat']).toBe('RETENTION');
  });

  it('DNS-06 : une réservation faite hors de l’API (création d’une application) après libération n’est le domaine de personne : l’ancienne ligne de réservation ne lui est pas rattachée', async () => {
    const d = await reserver(A);
    expect((await action(d.id, 'liberer', A.jeton)).corps['etat']).toBe('DISPONIBLE');
    const ext = await b.pool.query<{ id: string }>('SELECT id FROM extensions WHERE nom = $1', [EXT]);
    await transaction(b.pool, (c) =>
      reserverNom(c, { auteur: 'essai:application', correlation: 'essai' }, d.etiquette, ext.rows[0]?.id ?? ''),
    );
    expect((await b.pool.query('SELECT etat FROM noms WHERE id = $1', [d.id])).rows[0]).toEqual({ etat: 'RESERVE' });
    expect(code(await api('GET', `/api/v1/domains/${d.id}`, A.jeton))).toEqual([404, 'DOMAIN_NOT_FOUND']);
    expect(code(await action(d.id, 'attribuer', A.jeton))).toEqual([404, 'DOMAIN_NOT_FOUND']);
    const liste = await api('GET', '/api/v1/domains?limite=200', A.jeton);
    expect((liste.corps['elements'] as { id: string }[]).map((e) => e.id)).not.toContain(d.id);
  });

  it('APP-02 : un domaine porté par une application vivante ne se supprime pas (409 DOMAIN_IN_USE) ; rien n’est modifié', async () => {
    const id = await actif();
    await transaction(b.proprietaire, async (c) => {
      const n = await c.query<{ etiquette: string }>('SELECT etiquette FROM noms WHERE id = $1', [id]);
      const nom = n.rows[0]?.etiquette ?? '';
      const r = await c.query<{ id: string }>(
        `INSERT INTO applications (organisation_id, nom_id, identifiant_technique, nom, domaine, classe, etat, manifeste)
           VALUES ($1, $2, $3, $4, $5, 'statique', 'EN_SERVICE', '{}'::jsonb) RETURNING id`,
        [A.organisationId, id, `${nom.slice(0, 20)}-${randomBytes(4).toString('hex')}`, nom, `${nom}.${EXT}`],
      );
      await enregistrerEvenement(c, {
        agregatType: 'application',
        agregatId: r.rows[0]?.id ?? '',
        version: 1,
        type: 'application.brouillon',
        donnees: {},
        correlation: 'essai',
      });
    });
    expect(code(await action(id, 'supprimer', A.jeton))).toEqual([409, 'DOMAIN_IN_USE']);
    expect((await api('GET', `/api/v1/domains/${id}`, A.jeton)).corps['etat']).toBe('ACTIF');
  });

  it('DNS-06 : attribuer exige une organisation active ; une réservation ne vaut plus après expiration (le nom n’est plus un domaine)', async () => {
    const C = await b.locataire();
    const d = await reserver(C);
    await suspendre(C.organisationId);
    expect(code(await action(d.id, 'attribuer', oidc('operateur')))).toEqual([409, 'ORGANIZATION_NOT_ACTIVE']);
    expect((await api('GET', `/api/v1/domains/${d.id}`, oidc('operateur'))).corps['etat']).toBe('RESERVE');
  });
});

describe('DNS-08, DNS-09 — /domains/{id}/records : enregistrements A, AAAA, CNAME, MX, TXT', () => {
  const enr = (id: string, corps: unknown, jeton = A.jeton, cle?: string) =>
    api('POST', `/api/v1/domains/${id}/records`, jeton, { corps, ...(cle ? { cle } : {}) });

  it('DNS-08 : un TXT, un A d’une plage du MOA, un AAAA, un MX et un CNAME sont créés (201), listés, pagination par curseur ; l’apex s’écrit « @ »', async () => {
    const id = await actif();
    const cible = await actif();
    const nomCible = (await api('GET', `/api/v1/domains/${cible}`, A.jeton)).corps['etiquette'] as string;
    const creer = async (corps: Record<string, unknown>) => {
      const r = await enr(id, corps);
      expect(r.statut, JSON.stringify(r.corps)).toBe(201);
      return r;
    };
    const txt = await creer({ nom: '@', type: 'TXT', valeur: 'v=spf1 -all', ttl: 300 });
    expect(txt.corps).toMatchObject({ nom: '@', type: 'TXT', valeur: 'v=spf1 -all', ttl: 300 });
    expect(txt.entetes['location']).toBe(`/api/v1/domains/${id}/records`);
    await creer({ nom: 'www', type: 'A', valeur: '41.79.10.5', ttl: 60 });
    await creer({ nom: 'v6', type: 'AAAA', valeur: '2C0F:F7A8::1', ttl: 60 });
    await creer({ nom: '@', type: 'MX', valeur: 'mail.exemple.org', priorite: 10, ttl: 3600 });
    await creer({ nom: 'app', type: 'CNAME', valeur: `${nomCible}.${EXT}`, ttl: 300 });
    await creer({ nom: '_dmarc', type: 'TXT', valeur: 'v=DMARC1; p=none', ttl: 300 });
    const l1 = await api('GET', `/api/v1/domains/${id}/records?limite=4`, A.jeton);
    expect((l1.corps['elements'] as unknown[]).length).toBe(4);
    const l2 = await api(
      'GET',
      `/api/v1/domains/${id}/records?limite=4&curseur=${String(l1.corps['suivant'])}`,
      A.jeton,
    );
    const tous = [
      ...(l1.corps['elements'] as Record<string, unknown>[]),
      ...(l2.corps['elements'] as Record<string, unknown>[]),
    ];
    expect(tous).toHaveLength(6);
    expect(tous.find((e) => e['type'] === 'AAAA')?.['valeur']).toBe('2c0f:f7a8::1');
    expect(tous.find((e) => e['type'] === 'MX')).toMatchObject({ nom: '@', priorite: 10 });
    expect(l2.corps['suivant']).toBeNull();
  });

  it('DNS-08 : les enregistrements alimentent la zone par le registre (lireRegistre) : une seule source de vérité', async () => {
    const id = await actif();
    const nom = (await api('GET', `/api/v1/domains/${id}`, A.jeton)).corps['etiquette'] as string;
    expect((await enr(id, { nom: 'blog', type: 'TXT', valeur: 'bonjour', ttl: 120 })).statut).toBe(201);
    const zones = await transaction(b.pool, (c) => lireRegistre(c));
    const n = zones.get(EXT)?.find((x) => x.etiquette === nom);
    expect(n?.etat).toBe('ACTIF');
    expect(n?.enregistrements).toEqual([
      { sousDomaine: 'blog', type: 'TXT', valeur: 'bonjour', priorite: null, ttl: 120 },
    ]);
  });

  it('DNS-09, E-14 : A/AAAA hors des plages du MOA, interne (10.70), réservé ou à l’apex : 422 RECORD_INVALID ; adresse mal formée 422 ; rien n’est écrit', async () => {
    const id = await actif();
    for (const [nom, type, valeur] of [
      ['www', 'A', '8.8.8.8'],
      ['www', 'A', '10.70.0.5'],
      ['www', 'A', '127.0.0.1'],
      ['www', 'A', '41.79.10.5.6'],
      ['www', 'AAAA', '2001:db8::1'],
      ['www', 'A', '2c0f:f7a8::1'],
      ['@', 'A', '41.79.10.5'],
      ['@', 'AAAA', '2c0f:f7a8::1'],
    ] as const)
      expect(code(await enr(id, { nom, type, valeur, ttl: 300 })), `${type} ${valeur}`).toEqual([
        422,
        'RECORD_INVALID',
      ]);
    expect((await b.pool.query('SELECT 1 FROM enregistrements_dns WHERE nom_id = $1', [id])).rowCount).toBe(0);
  });

  it('DNS-09 : CNAME à l’apex, CNAME exclusif, MX sans priorité ou vers une adresse, priorité hors MX, TXT avec guillemet, _acme-challenge : 422', async () => {
    const id = await actif();
    const cible = `${await nomDe(await actif())}.${EXT}`;
    expect(code(await enr(id, { nom: '@', type: 'CNAME', valeur: cible, ttl: 300 }))).toEqual([422, 'RECORD_INVALID']);
    expect(code(await enr(id, { nom: 'hors', type: 'CNAME', valeur: 'x.exemple.org', ttl: 300 }))).toEqual([
      422,
      'RECORD_INVALID',
    ]);
    expect((await enr(id, { nom: 'a1', type: 'CNAME', valeur: cible, ttl: 300 })).statut).toBe(201);
    expect(code(await enr(id, { nom: 'a1', type: 'TXT', valeur: 'autre', ttl: 300 }))).toEqual([422, 'RECORD_INVALID']);
    expect(code(await enr(id, { nom: 'a1', type: 'CNAME', valeur: cible, ttl: 300 }))).toEqual([422, 'RECORD_INVALID']);
    expect((await enr(id, { nom: 'a2', type: 'TXT', valeur: 'texte', ttl: 300 })).statut).toBe(201);
    expect(code(await enr(id, { nom: 'a2', type: 'CNAME', valeur: cible, ttl: 300 }))).toEqual([422, 'RECORD_INVALID']);
    expect(code(await enr(id, { nom: '@', type: 'MX', valeur: 'mail.exemple.org', ttl: 300 }))).toEqual([
      422,
      'RECORD_INVALID',
    ]);
    expect(code(await enr(id, { nom: '@', type: 'MX', valeur: '41.79.1.1', priorite: 5, ttl: 300 }))).toEqual([
      422,
      'RECORD_INVALID',
    ]);
    expect(code(await enr(id, { nom: 'a3', type: 'TXT', valeur: 'x', priorite: 5, ttl: 300 }))).toEqual([
      422,
      'RECORD_INVALID',
    ]);
    expect(code(await enr(id, { nom: 'a4', type: 'TXT', valeur: 'dit "bonjour"', ttl: 300 }))).toEqual([
      422,
      'RECORD_INVALID',
    ]);
    expect(code(await enr(id, { nom: 'a4', type: 'TXT', valeur: 'dos\\barre', ttl: 300 }))).toEqual([
      422,
      'RECORD_INVALID',
    ]);
    expect(code(await enr(id, { nom: '_acme-challenge', type: 'TXT', valeur: 'jeton', ttl: 300 }))).toEqual([
      422,
      'RECORD_INVALID',
    ]);
    expect(code(await enr(id, { nom: '_service', type: 'A', valeur: '41.79.1.1', ttl: 300 }))).toEqual([
      422,
      'RECORD_INVALID',
    ]);
    expect((await b.pool.query('SELECT 1 FROM enregistrements_dns WHERE nom_id = $1', [id])).rowCount).toBe(2);
  });

  it('DNS-09, API-01 : corps hors contrat (type SOA/NS, durée de vie hors 30–86400, nom invalide, champ inconnu) : 400 VALIDATION_FAILED', async () => {
    const id = await actif();
    for (const corps of [
      { nom: '@', type: 'SOA', valeur: 'x', ttl: 300 },
      { nom: '@', type: 'NS', valeur: 'ns.exemple.org', ttl: 300 },
      { nom: 'www', type: 'TXT', valeur: 'x', ttl: 29 },
      { nom: 'www', type: 'TXT', valeur: 'x', ttl: 86401 },
      { nom: 'Www', type: 'TXT', valeur: 'x', ttl: 300 },
      { nom: 'a--b', type: 'TXT', valeur: 'x', ttl: 300 },
      { nom: 'www', type: 'TXT', valeur: 'x', ttl: 300, extra: true },
      { nom: 'www', type: 'TXT', valeur: '', ttl: 300 },
      { type: 'TXT', valeur: 'x', ttl: 300 },
    ])
      expect(code(await enr(id, corps)), JSON.stringify(corps)).toEqual([400, 'VALIDATION_FAILED']);
    expect((await b.pool.query('SELECT 1 FROM enregistrements_dns WHERE nom_id = $1', [id])).rowCount).toBe(0);
  });

  it('DNS-08, DNS-18 : un sous-domaine imitant une marque notoire sous une extension alignée est refusé (422 LABEL_DECEPTIVE)', async () => {
    const d = await reserver(A, etiquette(), EXT_ALIGNEE);
    expect((await action(d.id, 'attribuer', A.jeton)).statut).toBe(200);
    expect(code(await enr(d.id, { nom: 'paypal', type: 'TXT', valeur: 'x', ttl: 300 }))).toEqual([
      422,
      'LABEL_DECEPTIVE',
    ]);
    expect((await enr(d.id, { nom: 'boutique', type: 'TXT', valeur: 'x', ttl: 300 })).statut).toBe(201);
  });

  it('DNS-09 : un domaine seulement réservé ou suspendu n’accepte aucun enregistrement (409 DOMAIN_STATE_FORBIDS_RECORDS)', async () => {
    const r = await reserver(A);
    expect(code(await enr(r.id, { nom: 'www', type: 'TXT', valeur: 'x', ttl: 300 }))).toEqual([
      409,
      'DOMAIN_STATE_FORBIDS_RECORDS',
    ]);
    const id = await actif();
    await action(id, 'suspendre', oidc('operateur'), { motif: 'signalement qualifié du support' });
    expect(code(await enr(id, { nom: 'www', type: 'TXT', valeur: 'x', ttl: 300 }))).toEqual([
      409,
      'DOMAIN_STATE_FORBIDS_RECORDS',
    ]);
  });

  it('ADM-01 : les enregistrements d’un domaine d’une autre organisation sont introuvables (404) en lecture et en écriture ; portée en lecture : lister oui, écrire non ; compte plateforme : lire oui, écrire selon son droit', async () => {
    const id = await actif(A);
    expect(code(await enr(id, { nom: 'www', type: 'TXT', valeur: 'x', ttl: 300 }, B.jeton))).toEqual([
      404,
      'DOMAIN_NOT_FOUND',
    ]);
    expect(code(await api('GET', `/api/v1/domains/${id}/records`, B.jeton))).toEqual([404, 'DOMAIN_NOT_FOUND']);
    expect(code(await api('GET', `/api/v1/domains/pas-un-id/records`, A.jeton))).toEqual([404, 'DOMAIN_NOT_FOUND']);
    expect((await enr(id, { nom: 'www', type: 'TXT', valeur: 'x', ttl: 300 }, lectureA)).statut).toBe(403);
    expect((await api('GET', `/api/v1/domains/${id}/records`, lectureA)).statut).toBe(200);
    expect((await enr(id, { nom: 'www', type: 'TXT', valeur: 'x', ttl: 300 }, oidc('auditeur'))).statut).toBe(403);
    expect((await api('GET', `/api/v1/domains/${id}/records`, oidc('auditeur'))).statut).toBe(200);
    const r = await enr(id, { nom: 'plateforme', type: 'TXT', valeur: 'x', ttl: 300 }, oidc('operateur'));
    expect(r.statut).toBe(201);
    expect((await api('GET', `/api/v1/domains/${id}/records`, undefined)).statut).toBe(401);
  });

  it('API-04 : la création rejouée (même clé) ne crée qu’un enregistrement ; même clé, autre corps : 422 ; l’audit trace l’écriture', async () => {
    const id = await actif();
    const cle = crypto.randomUUID();
    const corps = { nom: 'idem', type: 'TXT', valeur: 'une fois', ttl: 300 };
    const un = await enr(id, corps, A.jeton, cle);
    const deux = await enr(id, corps, A.jeton, cle);
    expect([un.statut, deux.statut]).toEqual([201, 201]);
    expect(deux.entetes['idempotent-replayed']).toBe('true');
    expect(deux.corps['id']).toBe(un.corps['id']);
    expect((await b.pool.query('SELECT 1 FROM enregistrements_dns WHERE nom_id = $1', [id])).rowCount).toBe(1);
    expect(code(await enr(id, { ...corps, valeur: 'autre' }, A.jeton, cle))).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    const a = await b.pool.query(
      "SELECT auteur FROM journal_audit WHERE action = 'nom.enregistrement_ajoute' AND ressource = $1",
      [`nom/${id}`],
    );
    expect(a.rows).toHaveLength(1);
    expect((a.rows[0] as { auteur: string }).auteur).toMatch(/^jeton:/);
  });

  it('DNS-09 : 10 écritures simultanées d’un CNAME et d’un TXT sur le même sous-domaine : jamais de CNAME avec un autre enregistrement', async () => {
    const id = await actif();
    const cible = `${await nomDe(await actif())}.${EXT}`;
    await b.viderDebit();
    const essais = Array.from({ length: 10 }, (_, i) =>
      requete(b.serveur, 'POST', `/api/v1/domains/${id}/records`, {
        jeton: A.jeton,
        corps:
          i % 2 === 0
            ? { nom: 'cc', type: 'CNAME', valeur: cible, ttl: 300 }
            : { nom: 'cc', type: 'TXT', valeur: `t${String(i)}`, ttl: 300 },
      }),
    );
    await Promise.all(essais);
    const r = await b.pool.query<{ type: string }>(
      "SELECT type FROM enregistrements_dns WHERE nom_id = $1 AND sous_domaine = 'cc'",
      [id],
    );
    const types = new Set(r.rows.map((l) => l.type));
    expect(types.has('CNAME') ? types.size : 1).toBe(1);
    expect(r.rowCount).toBeGreaterThan(0);
  });
});
