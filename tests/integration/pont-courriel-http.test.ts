/**
 * D33, E-36 (SVC-07, SVC-11, SVC-12, SVC-13) — routes /bridge contre l'API réelle : droit de chaque route (rôle par
 * rôle), pont FERMÉ sans configuration (409, jamais un succès simulé), puis ouvert à l'essai dans une base d'essai
 * dont le verrou D33 est levé (seule cette base jetable : la migration de levée est une décision du MOA). Jetons signés
 * par une vraie clé, sans Keycloak ; PostgreSQL et Valkey réels.
 */
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { routesPlateforme } from '../../apps/api/src/http/serveur.js';
import { banc, requete, type Banc } from './api-base.js';
import { cleDkimEphemere, fichierCle, messageInterne } from './pont-courriel-banc.js';
import { creerApplicationEssai } from './services-banc.js';

const ISS = 'https://id.essai/realms/plateforme';
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
function jeton(sujet: string): string {
  const t = `${enc({ alg: 'ES256', kid: 'e1', typ: 'JWT' })}.${enc({
    iss: ISS,
    sub: sujet,
    aud: 'souverain-api',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 240,
  })}`;
  return `${t}.${createSign('SHA256').update(t).sign({ key: ec.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

let b: Banc;
const sfx = randomBytes(3).toString('hex');
const S = { sa: `sa-${sfx}`, op: `op-${sfx}`, aud: `aud-${sfx}`, sup: `sup-${sfx}` };
const cle = cleDkimEphemere();
const fichier = fichierCle(cle.privee);
const ENV_PONT = {
  SOUVERAIN_PONT_DOMAINE_RELAIS: 'relais.moa.test',
  SOUVERAIN_PONT_MACHINE_RELAIS: 'relais.moa.test:2525',
  SOUVERAIN_PONT_RELAIS_MEDIA: 'media-essai',
  SOUVERAIN_PONT_DKIM_SELECTEUR: 'sel1',
  SOUVERAIN_PONT_DKIM_CLE: fichier.chemin,
  SOUVERAIN_PONT_PROXY: 'proxy.sortie.test:3200',
};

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

beforeAll(async () => {
  const oidc = new VerificateurOidc([{ issuer: ISS, realm: 'plateforme', audience: 'souverain-api' }], Date.now, () =>
    Promise.resolve({ keys: [{ ...ec.publicKey.export({ format: 'jwk' }), kid: 'e1', use: 'sig' }] }),
  );
  b = await banc({ config: { oidc } });
  await compte(S.sa, 'super_administrateur');
  await compte(S.op, 'operateur');
  await compte(S.aud, 'auditeur');
  await compte(S.sup, 'support');
}, 120_000);
afterAll(async () => {
  for (const k of Object.keys(ENV_PONT)) Reflect.deleteProperty(process.env, k);
  fichier.nettoyer();
  await b.fermer();
});

const get = async (url: string, sujet: string | null) => {
  await b.viderDebit();
  return requete(b.serveur, 'GET', url, sujet !== null ? { jeton: jeton(sujet) } : {});
};
const post = async (url: string, sujet: string | null, corps: unknown = {}, cleIdem?: string) => {
  await b.viderDebit();
  return requete(b.serveur, 'POST', url, {
    ...(sujet !== null ? { jeton: jeton(sujet) } : {}),
    corps,
    ...(cleIdem !== undefined ? { cle: cleIdem } : {}),
  });
};

describe('E-36 — inventaire et droits des routes /bridge (ADM-01)', () => {
  it('ADM-01 : chaque route du pont est gardée par l’action attendue de la table des droits', () => {
    const vues = Object.fromEntries(
      routesPlateforme()
        .filter((r) => /\/bridge(\/|$)/.test(r.chemin))
        .map((r) => [`${r.methode} ${r.chemin}`, r.action]),
    );
    expect(vues).toEqual({
      'GET /api/v1/bridge': 'sortie.lire',
      'GET /api/v1/bridge/aliases': 'sortie.lire',
      'POST /api/v1/bridge/aliases': 'region.gerer',
      'GET /api/v1/bridge/journal': 'sortie.lire',
      'POST /api/v1/bridge/sortants': 'region.gerer',
      'POST /api/v1/bridge/organisations/:organisationId/actions/:action': 'region.gerer',
      'POST /api/v1/bridge/organisations/:organisationId/abus': 'abus.traiter',
      'POST /api/v1/bridge/arret': 'abus.traiter',
      'POST /api/v1/bridge/reprise': 'region.gerer',
    });
  });

  it('ADM-01 : sans jeton 401 ; support lit pas (403) mais arrête ; auditeur lit sans écrire ; opérateur lit et arrête, ne gère pas la région', async () => {
    const id = '0190a0b0-0000-7000-8000-0000000000ff';
    expect((await get('/api/v1/bridge', null)).statut).toBe(401);
    expect((await get('/api/v1/bridge', S.sup)).statut).toBe(403);
    expect((await get('/api/v1/bridge', S.aud)).statut).toBe(200);
    expect((await get('/api/v1/bridge', S.op)).statut).toBe(200);
    expect((await get('/api/v1/bridge/journal', S.aud)).statut).toBe(200);
    expect((await post('/api/v1/bridge/aliases', S.aud, {})).statut).toBe(403);
    expect((await post('/api/v1/bridge/aliases', S.op, {})).statut).toBe(403);
    expect((await post('/api/v1/bridge/sortants', S.op, {})).statut).toBe(403);
    expect((await post('/api/v1/bridge/reprise', S.op, {})).statut).toBe(403);
    expect((await post(`/api/v1/bridge/organisations/${id}/actions/activer`, S.op, { quotaJour: 5 })).statut).toBe(403);
    // abus.traiter : opérateur et support (motif absent : la garde laisse passer, le corps est refusé en 400)
    for (const s of [S.op, S.sup]) {
      expect((await post('/api/v1/bridge/arret', s, {})).statut).toBe(400);
      expect((await post(`/api/v1/bridge/organisations/${id}/abus`, s, {})).statut).toBe(400);
    }
    expect((await post('/api/v1/bridge/arret', S.aud, { motif: 'abus constaté sur le débit' })).statut).toBe(403);
  });
});

describe('D33 — fermé sans configuration (aucun succès simulé)', () => {
  it('D33 : état — fermé, les six éléments manquants sont NOMMÉS (jamais leurs valeurs) ; dépôt 409 BRIDGE_MODALITIES_MISSING et journalisé', async () => {
    for (const k of Object.keys(ENV_PONT)) Reflect.deleteProperty(process.env, k);
    const e = await get('/api/v1/bridge', S.aud);
    expect(e.corps).toMatchObject({ ouvert: false, motifFermeture: 'CONFIG_ABSENTE', organisationsActives: 0 });
    expect(e.corps['configurationManquante']).toEqual([
      'domaineRelais',
      'machineRelais',
      'relaisMedia',
      'dkimSelecteur',
      'dkimCle',
      'proxy',
    ]);
    const a = await creerApplicationEssai(b.proprietaire, {});
    const r = await post('/api/v1/bridge/sortants', S.sa, {
      organisationId: a.organisationId,
      boiteInterne: 'awa@societe.interne',
      destinataires: ['bob@exemple.test'],
      message: messageInterne({ de: 'awa@societe.interne', a: ['bob@exemple.test'] }).toString('base64'),
    });
    expect([r.statut, r.corps['code']]).toEqual([409, 'BRIDGE_MODALITIES_MISSING']);
    const j = await get(`/api/v1/bridge/journal?organisationId=${a.organisationId}&decision=REFUSE`, S.aud);
    expect((j.corps['elements'] as { motif: string }[])[0]?.motif).toBe('CONFIG_ABSENTE');
    expect((await b.pool.query('SELECT 1 FROM pont_sortants')).rowCount).toBe(0);
  });

  it('D33, SVC-13 : configuration complète MAIS service « bridge » non actif (verrou de la base) — 409 BRIDGE_LOCKED', async () => {
    Object.assign(process.env, ENV_PONT);
    const e = await get('/api/v1/bridge', S.sa);
    expect(e.corps).toMatchObject({ ouvert: false, motifFermeture: 'SERVICE_INACTIF', configurationManquante: [] });
    expect(JSON.stringify(e.corps)).not.toContain('relais.moa.test');
    expect(JSON.stringify(e.corps)).not.toContain(fichier.chemin);
    const a = await creerApplicationEssai(b.proprietaire, {});
    const r = await post('/api/v1/bridge/sortants', S.sa, {
      organisationId: a.organisationId,
      boiteInterne: 'awa@societe.interne',
      destinataires: ['bob@exemple.test'],
      message: messageInterne({ de: 'awa@societe.interne', a: ['bob@exemple.test'] }).toString('base64'),
    });
    expect([r.statut, r.corps['code']]).toEqual([409, 'BRIDGE_LOCKED']);
    // Le verrou D33 existant reste vrai : l'activation du service par l'API est toujours refusée.
    const act = await post('/api/v1/services/bridge/actions/activer', S.sa);
    expect(act.statut).toBe(404); // service non enregistré ici : rien n'a changé dans le verrou
  });
});

describe('E-36 — pont ouvert à l’essai (verrou levé dans cette base jetable seulement)', () => {
  let org = '';
  const boite = 'awa@societe.interne';
  const depot = (cleIdem: string, extra: Record<string, unknown> = {}) =>
    post(
      '/api/v1/bridge/sortants',
      S.sa,
      {
        organisationId: org,
        boiteInterne: boite,
        destinataires: ['bob@exemple.test'],
        message: messageInterne({ de: boite, a: ['bob@exemple.test'] }).toString('base64'),
        ...extra,
      },
      cleIdem,
    );

  beforeAll(async () => {
    Object.assign(process.env, ENV_PONT);
    await b.proprietaire.query('ALTER TABLE services_transverses DROP CONSTRAINT services_bridge_ferme');
    const app = await creerApplicationEssai(b.proprietaire, {});
    org = app.organisationId;
    await b.proprietaire.query(
      `INSERT INTO services_transverses (code, region, application_id, etat, resultat_tests, tests_le, tests_empreinte,
         cree_par, active_par, active_le) VALUES ('bridge', region_locale(), $1, 'ACTIF', 'REUSSI', now(), $2, 'essai', 'essai', now())`,
      [app.id, 'a'.repeat(64)],
    );
  });

  it('SVC-07 : alias, activation avec quota, dépôt 202, rejeu avec la même clé (idempotent, un seul message), refus du quota', async () => {
    expect((await get('/api/v1/bridge', S.sa)).corps).toMatchObject({ ouvert: true, configurationManquante: [] });
    const al = await post('/api/v1/bridge/aliases', S.sa, { organisationId: org, boiteInterne: boite });
    expect([al.statut, al.corps['aliasLocal']]).toEqual([201, 'awa.societe']);
    expect((await post('/api/v1/bridge/aliases', S.sa, { organisationId: org, boiteInterne: boite })).statut).toBe(200);
    expect(JSON.stringify(al.corps)).not.toContain('societe.interne');
    const liste = await get(`/api/v1/bridge/aliases?organisationId=${org}`, S.aud);
    expect((liste.corps['elements'] as unknown[]).length).toBe(1);

    expect((await depot(crypto.randomUUID())).corps['code']).toBe('BRIDGE_ORG_DISABLED');
    expect((await post(`/api/v1/bridge/organisations/${org}/actions/activer`, S.sa, {})).statut).toBe(400);
    const act = await post(`/api/v1/bridge/organisations/${org}/actions/activer`, S.sa, { quotaJour: 2 });
    expect(act.corps).toMatchObject({ actif: true, quotaJour: 2 });

    const k = crypto.randomUUID();
    const d1 = await depot(k);
    expect(d1.statut).toBe(202);
    expect(d1.corps['messageId']).toMatch(/^<[0-9a-f-]{36}@relais\.moa\.test>$/);
    const d2 = await depot(k);
    expect([d2.statut, d2.corps['id'], d2.entetes['idempotent-replayed']]).toEqual([202, d1.corps['id'], 'true']);
    expect((await b.pool.query('SELECT 1 FROM pont_sortants WHERE organisation_id = $1', [org])).rowCount).toBe(1);

    expect((await depot(crypto.randomUUID())).statut).toBe(202);
    const q = await depot(crypto.randomUUID());
    expect([q.statut, q.corps['code']]).toEqual([429, 'BRIDGE_QUOTA_EXCEEDED']);
    const j = await get(`/api/v1/bridge/journal?organisationId=${org}&decision=REFUSE`, S.aud);
    expect((j.corps['elements'] as { motif: string }[]).map((e) => e.motif)).toContain('QUOTA_JOUR');
  });

  it('SVC-13 : arrêt immédiat 409 BRIDGE_STOPPED puis reprise ; abus d’une organisation annule sa file ; désactivation refuse', async () => {
    const arret = await post('/api/v1/bridge/arret', S.op, { motif: 'abus constaté sur le débit sortant' });
    expect(arret.statut).toBe(200);
    const e = await get('/api/v1/bridge', S.aud);
    expect(e.corps).toMatchObject({ ouvert: false, motifFermeture: 'ARRET_URGENCE' });
    expect((e.corps['arrets'] as unknown[]).length).toBe(1);
    expect(((await depot(crypto.randomUUID())).corps as { code: string }).code).toBe('BRIDGE_STOPPED');
    expect((await post('/api/v1/bridge/reprise', S.sa, {})).corps).toEqual({ leve: true });

    const ab = await post(`/api/v1/bridge/organisations/${org}/abus`, S.sup, {
      motif: 'courrier en masse non sollicité',
    });
    expect(ab.corps).toMatchObject({ organisationId: org, messagesAnnules: 2 });
    expect(((await depot(crypto.randomUUID())).corps as { code: string }).code).toBe('BRIDGE_STOPPED');
    expect((await post('/api/v1/bridge/reprise', S.sa, { organisationId: org })).corps).toEqual({ leve: true });

    const des = await post(`/api/v1/bridge/organisations/${org}/actions/desactiver`, S.sa, { motif: 'demande' });
    expect(des.corps).toMatchObject({ actif: false });
    expect(((await depot(crypto.randomUUID())).corps as { code: string }).code).toBe('BRIDGE_ORG_DISABLED');
  });

  it('SVC-11 : validation — champ inconnu, destinataires vides, clé absente refusés ; aucune boîte interne dans les réponses', async () => {
    expect((await depot(crypto.randomUUID(), { inconnu: 1 })).statut).toBe(400);
    expect((await depot(crypto.randomUUID(), { destinataires: [] })).statut).toBe(400);
    const sansCle = await requete(b.serveur, 'POST', '/api/v1/bridge/sortants', {
      jeton: jeton(S.sa),
      corps: {},
      cle: null,
    });
    expect(sansCle.corps['code']).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const toutes = await get('/api/v1/bridge/journal?limite=200', S.aud);
    expect(JSON.stringify(toutes.corps)).not.toContain('societe.interne');
  });
});
