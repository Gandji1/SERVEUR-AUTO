/**
 * T5-01 — routes /egress et /services (SVC-11, SVC-12, SVC-13) contre l'API réelle : droits de la table (rôle par rôle),
 * approbation par un opérateur, journal paginé, idempotence, activation après essais, Bridge refusé. Jetons signés de bout
 * en bout par une vraie clé (VerificateurOidc), sans Keycloak ; PostgreSQL et Valkey réels.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ingererJournalProxy } from '../../apps/api/src/domaine/config-proxy-sortie.js';
import { reglesEffectives, synchroniserDemandes } from '../../apps/api/src/domaine/sorties.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { routesPlateforme } from '../../apps/api/src/http/serveur.js';
import { banc, requete, type Banc } from './api-base.js';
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
  await b.fermer();
});

const get = async (url: string, sujet: string | null) => {
  await b.viderDebit();
  return requete(b.serveur, 'GET', url, sujet !== null ? { jeton: jeton(sujet) } : {});
};
const post = async (url: string, sujet: string | null, corps: unknown = {}, cle?: string) => {
  await b.viderDebit();
  return requete(b.serveur, 'POST', url, {
    ...(sujet !== null ? { jeton: jeton(sujet) } : {}),
    corps,
    ...(cle !== undefined ? { cle } : {}),
  });
};

describe('SVC-11, SVC-12, SVC-13 — inventaire et droits des routes', () => {
  it('ADM-01 : chaque route de T5-01 est gardée par l’action attendue de la table des droits', () => {
    const vues = Object.fromEntries(
      routesPlateforme()
        .filter((r) => /\/(egress|services)(\/|$)/.test(r.chemin))
        .map((r) => [`${r.methode} ${r.chemin}`, r.action]),
    );
    expect(vues).toEqual({
      'GET /api/v1/egress/rules': 'sortie.lire',
      'GET /api/v1/egress/rules/:regleId': 'sortie.lire',
      'POST /api/v1/egress/rules/:regleId/actions/:action': 'sortie.approuver',
      'GET /api/v1/egress/journal': 'sortie.lire',
      'GET /api/v1/services': 'noeud.lire',
      'POST /api/v1/services': 'region.gerer',
      'POST /api/v1/services/:code/tests': 'region.gerer',
      'POST /api/v1/services/:code/actions/:action': 'region.gerer',
    });
  });

  it('ADM-01 : sans jeton 401 ; support 403 ; auditeur lit mais n’approuve pas ; opérateur n’active pas de service', async () => {
    expect((await get('/api/v1/egress/rules', null)).statut).toBe(401);
    expect((await get('/api/v1/egress/rules', S.sup)).statut).toBe(403);
    expect((await get('/api/v1/egress/rules', S.aud)).statut).toBe(200);
    const id = '0190a0b0-0000-7000-8000-0000000000ff';
    expect((await post(`/api/v1/egress/rules/${id}/actions/approuver`, S.aud)).statut).toBe(403);
    expect((await post(`/api/v1/egress/rules/${id}/actions/approuver`, S.sup)).statut).toBe(403);
    expect((await get('/api/v1/services', S.op)).statut).toBe(200);
    expect((await post('/api/v1/services', S.op, { code: 'sms', applicationId: id })).statut).toBe(403);
    expect((await post('/api/v1/services/sms/actions/activer', S.op)).statut).toBe(403);
  });
});

describe('SVC-11 — approbation par un opérateur, journal', () => {
  it('SVC-11 : la déclaration devient une demande ; l’opérateur l’approuve (port, expiration, quotas) ; rejouer la même clé rejoue', async () => {
    const a = await creerApplicationEssai(b.proprietaire, { sorties: [{ host: 'api.paiement.test', port: 443 }] });
    await transaction(b.pool, (c) => synchroniserDemandes(c, { auteur: 'systeme:essai', correlation: 'x' }));
    const l = await get(`/api/v1/egress/rules?applicationId=${a.id}&etat=DEMANDEE`, S.op);
    expect(l.statut).toBe(200);
    const regle = (l.corps['elements'] as { id: string; etat: string; hote: string }[])[0];
    expect(regle).toMatchObject({ etat: 'DEMANDEE', hote: 'api.paiement.test' });
    const id = regle?.id ?? '';
    expect((await post(`/api/v1/egress/rules/${id}/actions/approuver`, S.op, { inconnu: 1 })).statut).toBe(400);
    expect((await post(`/api/v1/egress/rules/${id}/actions/fusionner`, S.op)).statut).toBe(404);
    expect((await post(`/api/v1/egress/rules/${id}/actions/approuver`, S.op, { dureeJours: 400 })).statut).toBe(400);
    const cle = crypto.randomUUID();
    const r = await post(
      `/api/v1/egress/rules/${id}/actions/approuver`,
      S.op,
      { dureeJours: 30, quotaRequetesHeure: 50 },
      cle,
    );
    expect([r.statut, JSON.stringify(r.corps)]).toEqual([200, expect.any(String)]);
    expect(r.corps).toMatchObject({ etat: 'APPROUVEE', decidePar: `oidc:${S.op}`, quotaRequetesHeure: 50 });
    expect(typeof r.corps['portProxy']).toBe('number');
    const rejeu = await post(
      `/api/v1/egress/rules/${id}/actions/approuver`,
      S.op,
      { dureeJours: 30, quotaRequetesHeure: 50 },
      cle,
    );
    expect([rejeu.statut, rejeu.entetes['idempotent-replayed']]).toEqual([200, 'true']);
    // Une seconde décision sur la même règle (autre clé) : 409.
    const encore = await post(`/api/v1/egress/rules/${id}/actions/approuver`, S.op, {});
    expect([encore.statut, encore.corps['code']]).toEqual([409, 'EGRESS_RULE_STATE']);
    expect((await get(`/api/v1/egress/rules/${id}`, S.aud)).corps).toMatchObject({ id, etat: 'APPROUVEE' });
    expect((await get('/api/v1/egress/rules/pas-un-uuid', S.aud)).statut).toBe(404);
    const audit = await b.proprietaire.query(
      "SELECT 1 FROM journal_audit WHERE action = 'sortie.approuver' AND ressource LIKE $1",
      [`%${id}`],
    );
    expect(audit.rowCount).toBe(1);
  });

  it('SVC-11 : le journal des sorties est paginé du plus récent au plus ancien, filtrable, refusé et autorisé', async () => {
    const a = await creerApplicationEssai(b.proprietaire, { sorties: [{ host: 'api.paiement.test', port: 443 }] });
    await transaction(b.pool, (c) => synchroniserDemandes(c, { auteur: 'systeme:essai', correlation: 'x' }));
    const id = (await get(`/api/v1/egress/rules?applicationId=${a.id}`, S.op)).corps['elements'] as { id: string }[];
    const approuvee = await post(`/api/v1/egress/rules/${id[0]?.id ?? ''}/actions/approuver`, S.op);
    const port = Number(approuvee.corps['portProxy']);
    const t = Math.floor(Date.now() / 1000);
    await ingererJournalProxy(
      b.pool,
      [
        {
          cle: `http:${a.id}:1`,
          ligne: `${String(t)}.000 ${String(port)} TCP_TUNNEL 200 10 20 CONNECT api.paiement.test:443`,
        },
        {
          cle: `http:${a.id}:2`,
          ligne: `${String(t)}.100 ${String(port)} TCP_DENIED 403 0 0 CONNECT evil.exemple.test:443`,
        },
        {
          cle: `http:${a.id}:3`,
          ligne: `${String(t)}.200 ${String(port)} TCP_DENIED 403 0 0 CONNECT evil2.exemple.test:443`,
        },
      ],
      await reglesEffectives(b.pool, new Date()),
    );
    const p1 = await get(`/api/v1/egress/journal?applicationId=${a.id}&limite=2`, S.aud);
    const e1 = p1.corps['elements'] as { hote: string; decision: string; motif?: string }[];
    expect(e1.map((e) => e.hote)).toEqual(['evil2.exemple.test', 'evil.exemple.test']);
    expect(typeof p1.corps['suivant']).toBe('string');
    const p2 = await get(
      `/api/v1/egress/journal?applicationId=${a.id}&limite=2&curseur=${encodeURIComponent(String(p1.corps['suivant']))}`,
      S.aud,
    );
    expect((p2.corps['elements'] as { hote: string }[]).map((e) => e.hote)).toEqual(['api.paiement.test']);
    const refus = await get(`/api/v1/egress/journal?applicationId=${a.id}&decision=REFUSEE`, S.aud);
    expect((refus.corps['elements'] as { motif: string }[]).every((e) => e.motif === 'NON_AUTORISEE')).toBe(true);
    expect((await get('/api/v1/egress/journal?decision=PEUTETRE', S.aud)).statut).toBe(400);
    expect((await get('/api/v1/egress/journal?inconnu=1', S.aud)).statut).toBe(400);
  });
});

describe('SVC-12, SVC-13, D33 — services par l’API', () => {
  const empreinte = createHash('sha256').update('rapport').digest('hex');
  it('SVC-13 : enregistrer, essais, activer, désactiver — dans l’ordre ; le moteur d’applications reçoit une tâche pour la seule application', async () => {
    const a = await creerApplicationEssai(b.proprietaire, {});
    const site = await creerApplicationEssai(b.proprietaire, { classe: 'bronze' });
    const bronze = await creerApplicationEssai(b.proprietaire, { classe: 'bronze' });
    expect((await post('/api/v1/services', S.sa, { code: 'annuaire', applicationId: bronze.id })).corps['code']).toBe(
      'SERVICE_CLASS_TOO_LOW',
    );
    const cree = await post('/api/v1/services', S.sa, { code: 'annuaire', applicationId: a.id });
    expect([cree.statut, cree.corps['etat']]).toEqual([201, 'INACTIF']);
    const avant = await post('/api/v1/services/annuaire/actions/activer', S.sa);
    expect([avant.statut, avant.corps['code']]).toEqual([409, 'SERVICE_TESTS_REQUIRED']);
    const partiel = await post('/api/v1/services/annuaire/tests', S.sa, {
      resultat: 'REUSSI',
      couverts: ['SVC-01'],
      reference: 'rapport',
      empreinte,
    });
    expect([partiel.statut, partiel.corps['code']]).toEqual([422, 'SERVICE_TESTS_INCOMPLETE']);
    expect(
      (
        await post('/api/v1/services/annuaire/tests', S.sa, {
          resultat: 'REUSSI',
          couverts: ['SVC-01', 'TST-46'],
          reference: 'rapport',
          empreinte: 'x',
        })
      ).statut,
    ).toBe(400);
    const ok = await post('/api/v1/services/annuaire/tests', S.sa, {
      resultat: 'REUSSI',
      couverts: ['SVC-01', 'TST-46'],
      reference: 'rapport',
      empreinte,
    });
    expect([ok.statut, ok.corps['resultatTests']]).toEqual([200, 'REUSSI']);
    const act = await post('/api/v1/services/annuaire/actions/activer', S.sa);
    expect([act.statut, act.corps['etat']]).toEqual([200, 'ACTIF']);
    const des = await post('/api/v1/services/annuaire/actions/desactiver', S.sa, { motif: 'maintenance' });
    expect([des.statut, des.corps['etat']]).toEqual([200, 'INACTIF']);
    expect((await post('/api/v1/services/annuaire/actions/arreter', S.sa)).statut).toBe(404);
    const t = await b.proprietaire.query<{ ressource_id: string; parametres: { action: string } }>(
      "SELECT ressource_id, parametres FROM taches WHERE type = 'application.agir' AND ressource_id = ANY($1)",
      [[a.id, site.id]],
    );
    expect(t.rows.map((r) => [r.ressource_id, r.parametres.action])).toEqual([[a.id, 'desactiver']]);
    const liste = await get('/api/v1/services', S.aud);
    const vue = liste.corps['elements'] as { code: string; etat: string }[];
    expect(vue).toHaveLength(10);
    expect(vue.find((v) => v.code === 'annuaire')?.etat).toBe('INACTIF');
    expect(vue.find((v) => v.code === 'messagerie')?.etat).toBe('NON_ENREGISTRE');
  });

  it('D33 : le Bridge s’enregistre mais l’API refuse de l’activer (409 BRIDGE_MODALITIES_MISSING), essais réussis ou non', async () => {
    const a = await creerApplicationEssai(b.proprietaire, {});
    expect((await post('/api/v1/services', S.sa, { code: 'bridge', applicationId: a.id })).statut).toBe(201);
    await post('/api/v1/services/bridge/tests', S.sa, {
      resultat: 'REUSSI',
      couverts: ['SVC-11', 'SVC-12', 'TST-46'],
      reference: 'rapport',
      empreinte,
    });
    const r = await post('/api/v1/services/bridge/actions/activer', S.sa);
    expect([r.statut, r.corps['code']]).toEqual([409, 'BRIDGE_MODALITIES_MISSING']);
    const vue = (await get('/api/v1/services', S.sa)).corps['elements'] as { code: string; etat: string }[];
    expect(vue.find((v) => v.code === 'bridge')?.etat).toBe('INACTIF');
  });
});
