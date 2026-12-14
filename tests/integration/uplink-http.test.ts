/**
 * T2-12 — PRF-04 : routes HTTP de la capacité montante, de bout en bout (serveur NestJS réel, VRAI Keycloak,
 * vraie base, migration 0050) : POST /uplink-measurements (corps validé, 201, idempotence, 422 sur sortie iperf3
 * en échec, valeur 0 refusée, droits region.gerer) et GET /uplink-capacity (forme, absence de mesure, droits).
 * Les sorties iperf3 déposées ici sont fabriquées (le vrai iperf3 est exercé par mesure-montante.test.ts).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { banc, requete, type Banc } from './api-base.js';

const KC = inject('keycloakUrl');
const suffixe = randomBytes(4).toString('hex');
const REALM = `plateforme-montante-${suffixe}`;
const AUDIENCE = 'souverain-api';
const REGION = `reg-${suffixe}`;
let b: Banc;
let admin = '';
const jetons: Record<string, string> = {};

async function kc(chemin: string, methode = 'GET', corps?: unknown): Promise<unknown> {
  const r = await fetch(`${KC}/admin/realms${chemin}`, {
    method: methode,
    headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
    ...(corps !== undefined ? { body: JSON.stringify(corps) } : {}),
  });
  if (!r.ok) throw new Error(`${methode} ${chemin} : ${String(r.status)} ${await r.text()}`);
  const t = await r.text();
  return t === '' ? undefined : (JSON.parse(t) as unknown);
}

async function compte(login: string, roles: string[]): Promise<string> {
  const mdp = randomBytes(12).toString('hex');
  await kc(`/${REALM}/users`, 'POST', {
    username: login,
    enabled: true,
    emailVerified: true,
    email: `${login}@essai.invalid`,
    firstName: 'Essai',
    lastName: login,
    credentials: [{ type: 'password', value: mdp, temporary: false }],
  });
  const u = (await kc(`/${REALM}/users?username=${login}&exact=true`)) as { id: string }[];
  const sujet = u[0]?.id ?? '';
  await transaction(b.pool, async (c) => {
    const ins = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [sujet],
    );
    const id = ins.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: id,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: 'essai',
    });
    for (const r of roles) await c.query('INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, $2)', [id, r]);
  });
  const t = await fetch(`${KC}/realms/${REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'panneau-essai',
      username: login,
      password: mdp,
      scope: 'openid',
    }),
  });
  const j = (await t.json()) as { access_token?: string };
  if (j.access_token === undefined) throw new Error('jeton refusé');
  return j.access_token;
}

beforeAll(async () => {
  const a = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: 'admin',
      password: inject('keycloakAdmin'),
    }),
  });
  admin = ((await a.json()) as { access_token: string }).access_token;
  await kc('', 'POST', {
    realm: REALM,
    enabled: true,
    accessTokenLifespan: 300,
    clients: [
      {
        clientId: 'panneau-essai',
        publicClient: true,
        directAccessGrantsEnabled: true, // essai seulement
        standardFlowEnabled: false,
        protocolMappers: [
          {
            name: 'audience',
            protocol: 'openid-connect',
            protocolMapper: 'oidc-audience-mapper',
            config: { 'included.custom.audience': AUDIENCE, 'access.token.claim': 'true' },
          },
        ],
      },
    ],
  });
  b = await banc({
    config: {
      oidc: new VerificateurOidc([{ issuer: `${KC}/realms/${REALM}`, realm: 'plateforme', audience: AUDIENCE }]),
    },
  });
  jetons['sa'] = await compte('sa1', ['super_administrateur']);
  jetons['op'] = await compte('op1', ['operateur']);
}, 120_000);
afterAll(async () => {
  await b.fermer();
});

const iperf = (mbps: number): unknown => ({ end: { sum_received: { bits_per_second: mbps * 1e6 } } });
const poster = async (corps: unknown, o: { jeton?: string | null; cle?: string | null } = {}) => {
  await b.viderDebit(); // limiteur de débit propre à ce banc : les essais ne s'y heurtent pas
  return requete(b.serveur, 'POST', '/api/v1/uplink-measurements', {
    ...(o.jeton !== null ? { jeton: o.jeton ?? (jetons['sa'] as string) } : {}),
    corps,
    ...(o.cle !== undefined ? { cle: o.cle } : {}),
  });
};
const lire = async (jeton: string | null = jetons['sa'] ?? '') => {
  await b.viderDebit();
  return requete(b.serveur, 'GET', '/api/v1/uplink-capacity', jeton === null ? {} : { jeton });
};
const compter = async (): Promise<number> =>
  Number((await b.pool.query<{ n: string }>('SELECT count(*) AS n FROM mesures_montantes')).rows[0]?.n);

describe('PRF-04 — GET /uplink-capacity, sans mesure', () => {
  it('PRF-04 : sans aucune mesure, la liste est vide (jamais de région à 0) et la forme est { elements, suivant }', async () => {
    const r = await lire();
    expect(r.statut).toBe(200);
    expect(r.corps).toEqual({ elements: [], suivant: null });
  });
  it('PRF-04 : GET exige un jeton (401) et le droit noeud.lire ; le rôle opérateur le possède', async () => {
    expect((await lire(null)).statut).toBe(401);
    expect((await lire(jetons['op'] ?? '')).statut).toBe(200);
  });
});

describe('PRF-04 — POST /uplink-measurements : validation, droits, refus', () => {
  it('PRF-04 : le dépôt exige un jeton (401) et le droit region.gerer (403 pour un opérateur)', async () => {
    const corps = { region: REGION, liaison: 'lien-a', sorties: [iperf(940)] };
    expect((await poster(corps, { jeton: null })).statut).toBe(401);
    const r = await poster(corps, { jeton: jetons['op'] ?? '' });
    expect(r.statut).toBe(403);
    expect(await compter()).toBe(0);
  });

  it('PRF-04 : un corps invalide est refusé (400 VALIDATION_FAILED) et rien n’est stocké', async () => {
    const valide = { region: REGION, liaison: 'lien-a', sorties: [iperf(940)] };
    const invalides: unknown[] = [
      {},
      { ...valide, region: undefined },
      { ...valide, liaison: undefined },
      { ...valide, sorties: undefined },
      { ...valide, sorties: [] },
      { ...valide, sorties: Array.from({ length: 21 }, () => iperf(940)) },
      { ...valide, sorties: ['texte'] },
      { ...valide, region: 'Majuscules Interdites' },
      { ...valide, supplementaire: 1 },
    ];
    for (const corps of invalides) {
      const r = await poster(corps);
      expect(r.statut, JSON.stringify(corps)).toBe(400);
      expect(r.corps['code']).toBe('VALIDATION_FAILED');
    }
    expect(await compter()).toBe(0);
  });

  it('PRF-04 : sans Idempotency-Key, le dépôt est refusé (400)', async () => {
    const r = await poster({ region: REGION, liaison: 'lien-a', sorties: [iperf(940)] }, { cle: null });
    expect(r.statut).toBe(400);
    expect(r.corps['code']).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('PRF-04 : une sortie iperf3 en échec, sans débit ou à 0 est refusée (422 MESURE_INVALIDE) et ne laisse aucun zéro', async () => {
    for (const mauvaise of [
      { error: 'unable to connect to server: Connection refused' },
      iperf(0),
      { end: { sum_received: { bits_per_second: -5 } } },
      { end: { sum_received: { bits_per_second: 'beaucoup' } } },
      {},
    ]) {
      const r = await poster({ region: REGION, liaison: 'lien-a', sorties: [mauvaise] });
      expect(r.statut, JSON.stringify(mauvaise)).toBe(422);
      expect(r.corps['code']).toBe('MESURE_INVALIDE');
    }
    // Une seule série en échec dans un lot refuse TOUT le lot.
    const lot = await poster({ region: REGION, liaison: 'lien-a', sorties: [iperf(940), iperf(0)] });
    expect(lot.statut).toBe(422);
    expect(await compter()).toBe(0);
    expect((await lire()).corps).toEqual({ elements: [], suivant: null });
  });
});

describe('PRF-04 — POST puis GET /uplink-capacity', () => {
  it('PRF-04 : un dépôt valide rend 201 { series } ; rejoué avec la même clé, il n’est pas stocké deux fois', async () => {
    const cle = randomUUID();
    const corps = { region: REGION, liaison: 'lien-a', sorties: [iperf(940), iperf(950)] };
    const r1 = await poster(corps, { cle });
    expect(r1.statut).toBe(201);
    expect(r1.corps).toEqual({ series: 2 });
    const avant = await compter();
    expect(avant).toBe(2);
    const r2 = await poster(corps, { cle });
    expect(r2.statut).toBe(201);
    expect(r2.corps).toEqual({ series: 2 });
    expect(await compter()).toBe(avant);
    // Même clé, autre corps : refus, rien de stocké.
    const r3 = await poster({ ...corps, liaison: 'lien-b' }, { cle });
    expect(r3.statut).toBe(422);
    expect(r3.corps['code']).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await compter()).toBe(avant);
  });

  it('PRF-04 : deux liaisons de 940 Mbit/s donnent 1880 au total et 940 après perte ; forme exacte de la réponse', async () => {
    expect((await poster({ region: REGION, liaison: 'lien-b', sorties: [iperf(940)] })).statut).toBe(201);
    const r = await lire();
    expect(r.statut).toBe(200);
    expect(r.corps['suivant']).toBeNull();
    const elements = r.corps['elements'] as Record<string, unknown>[];
    expect(elements).toHaveLength(1);
    const e = elements[0] ?? {};
    expect(Object.keys(e).sort()).toEqual(['apresPerteMbps', 'liaisons', 'mesureLe', 'region', 'totalMbps']);
    expect(e['region']).toBe(REGION);
    // lien-a : minimum des séries (940 et 950) = 940 ; lien-b : 940.
    expect(e['liaisons']).toEqual([
      { liaison: 'lien-a', mbps: 940 },
      { liaison: 'lien-b', mbps: 940 },
    ]);
    expect(e['totalMbps']).toBe(1880);
    expect(e['apresPerteMbps']).toBe(940);
    expect(e['mesureLe']).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  });

  it('PRF-04 : seul le dernier lot de chaque liaison compte ; une région sans mesure reste absente', async () => {
    expect((await poster({ region: REGION, liaison: 'lien-a', sorties: [iperf(500)] })).statut).toBe(201);
    const e = ((await lire()).corps['elements'] as Record<string, unknown>[]).map((x) => x['region']);
    expect(e).toEqual([REGION]);
    const r = (await lire()).corps['elements'] as { totalMbps: number; apresPerteMbps: number }[];
    expect(r[0]?.totalMbps).toBe(1440);
    expect(r[0]?.apresPerteMbps).toBe(500);
  });
});
