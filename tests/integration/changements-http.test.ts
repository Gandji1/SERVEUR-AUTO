/**
 * T2-14 — routes HTTP des changements (EXP-05, EXP-06, TST-39, ENG-10) sur le VRAI serveur, la vraie base et le vrai
 * Valkey : jetons d'identité signés par une clé RSA de l'essai et vérifiés par VerificateurOidc (signature, émetteur,
 * audience, expiration) ; aucun Keycloak requis. Éprouvé : 401 (sans jeton, jeton d'API, mauvaise signature), 403
 * (autre realm, compte inconnu, rôle insuffisant), identité du demandeur et de l'approbateur tirée du compte
 * authentifié et jamais du corps, demandeur ≠ approbateur, voie renforcée, Idempotency-Key, rôle relu en base.
 */
import { createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { empreinteChangement, verifierJournalChangements } from '../../apps/api/src/domaine/changements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { banc, requete, type Banc } from './api-base.js';
import { provisionnerCompte } from './comptes-plateforme.js';

const ISS_P = 'https://id.essai/realms/plateforme';
const ISS_L = 'https://id.essai/realms/locataires';
const AUD = 'souverain-api';
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const cle = generateKeyPairSync('rsa', { modulusLength: 2048 });
const autre = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...cle.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' }] };

function jwt(sujet: string, o: { iss?: string; signataire?: typeof cle } = {}): string {
  const t = Math.floor(Date.now() / 1000);
  const corps = `${enc({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${enc({ iss: o.iss ?? ISS_P, sub: sujet, aud: AUD, iat: t, exp: t + 240 })}`;
  const s = createSign('SHA256')
    .update(corps)
    .sign((o.signataire ?? cle).privateKey);
  return `${corps}.${s.toString('base64url')}`;
}

const H = (c: string): string => `sha256:${c.repeat(64)}`;
const PREUVE = {
  grappe: 'c5-preprod',
  noeuds: 3,
  noeudsPrets: 3,
  versionsProduction: H('a'),
  versionsPreprod: H('a'),
  etatInitial: H('1'),
  etatApresChangement: H('2'),
  etatApresRetour: H('1'),
};
const HEURE = 3_600_000;

let b: Banc;
const suffixe = randomBytes(3).toString('hex');
const S = {
  alice: `alice-${suffixe}`,
  bob: `bob-${suffixe}`,
  chef: `chef-${suffixe}`, // super-administrateur qui demande
  op: `op-${suffixe}`,
  aud: `aud-${suffixe}`,
  sup: `sup-${suffixe}`,
  vide: `vide-${suffixe}`, // compte sans rôle
  retire: `retire-${suffixe}`,
  secours: `secours-${suffixe}`,
};

beforeAll(async () => {
  const oidc = new VerificateurOidc(
    [
      { issuer: ISS_P, realm: 'plateforme', audience: AUD },
      { issuer: ISS_L, realm: 'locataires', audience: AUD },
    ],
    Date.now,
    () => Promise.resolve(jwks),
  );
  b = await banc({ config: { oidc } });
  const sa = ['super_administrateur'];
  for (const [sujet, roles] of [
    [S.alice, sa],
    [S.bob, sa],
    [S.chef, sa],
    [S.retire, sa],
    [S.secours, sa],
    [S.op, ['operateur']],
    [S.aud, ['auditeur']],
    [S.sup, ['support']],
    [S.vide, []],
  ] as const)
    await provisionnerCompte(b.pool, sujet, roles);
}, 120_000);
afterAll(async () => {
  await b.fermer();
});
beforeEach(async () => {
  await b.viderDebit();
});

type Rep = Awaited<ReturnType<typeof requete>>;
const get = (sujet: string, url: string): Promise<Rep> => requete(b.serveur, 'GET', url, { jeton: jwt(sujet) });
const post = (sujet: string, url: string, corps: unknown = {}, cleIdem?: string | null): Rep | Promise<Rep> =>
  requete(b.serveur, 'POST', url, { jeton: jwt(sujet), corps, ...(cleIdem !== undefined ? { cle: cleIdem } : {}) });

const NOUVEAU = (urgent = false): Record<string, unknown> => ({
  titre: 'Délai de l’application d’exemple',
  description: 'Passe le délai de 30 à 45 secondes (paramètre sans état).',
  cible: 'parametre',
  empreinte: empreinteChangement({ delai: 45, alea: randomBytes(4).toString('hex') }),
  ...(urgent ? { urgent: true, justificationUrgence: 'Correctif d’une alerte de sécurité en cours.' } : {}),
});
const EVALUATION = (risque = 'faible'): Record<string, unknown> => {
  const m = Date.now();
  return {
    risque,
    evaluation: 'Paramètre sans état ; reprise automatique.',
    planRetourArriere: 'Réappliquer le manifeste de référence puis constater l’état initial.',
    fenetre: { debut: new Date(m - HEURE).toISOString(), fin: new Date(m + HEURE).toISOString() },
  };
};

/** Mène un changement jusqu'à PREPROD_REUSSIE par les routes (demandeur : `par`). */
async function jusquaPreproduction(par: string, o: { urgent?: boolean; risque?: string } = {}): Promise<string> {
  const d = await post(par, '/api/v1/changes', NOUVEAU(o.urgent === true));
  expect(d.statut, JSON.stringify(d.corps)).toBe(201);
  const id = String(d.corps['id']);
  expect((await post(par, `/api/v1/changes/${id}/evaluation`, EVALUATION(o.risque))).statut).toBe(200);
  expect((await post(par, `/api/v1/changes/${id}/actions/ouvrir_essai`)).corps).toEqual({ etat: 'ESSAI_PREPROD' });
  const p = await post(par, `/api/v1/changes/${id}/preproduction-proof`, PREUVE);
  expect(p.statut, JSON.stringify(p.corps)).toBe(201);
  expect(p.corps['etat']).toBe('PREPROD_REUSSIE');
  return id;
}

describe('EXP-06, ENG-10 — authentification et droits des routes des changements', () => {
  const ID = '0190a0b0-0000-7000-8000-0000000000ff';
  const ROUTES: readonly (readonly ['GET' | 'POST', string])[] = [
    ['GET', '/api/v1/changes'],
    ['GET', `/api/v1/changes/${ID}`],
    ['POST', '/api/v1/changes'],
    ['POST', `/api/v1/changes/${ID}/evaluation`],
    ['POST', `/api/v1/changes/${ID}/preproduction-proof`],
    ['POST', `/api/v1/changes/${ID}/enhanced-approval`],
    ...(
      ['ouvrir_essai', 'echouer_essai', 'approuver', 'refuser', 'declencher', 'terminer', 'revenir', 'annuler'] as const
    ).map((e) => ['POST', `/api/v1/changes/${ID}/actions/${e}`] as const),
    ['POST', '/api/v1/freezes'],
  ];

  it('EXP-06 : sans jeton, 401 sur chaque route ; un jeton d’API de locataire (agent, système) n’ouvre aucune route', async () => {
    const l = await b.locataire();
    for (const [m, url] of ROUTES) {
      await b.viderDebit();
      const sans = await requete(b.serveur, m, url, {});
      expect([m, url, sans.statut, sans.corps['code']]).toEqual([m, url, 401, 'UNAUTHENTICATED']);
      const jeton = await requete(b.serveur, m, url, { jeton: l.jeton });
      expect([m, url, jeton.statut, jeton.corps['code']]).toEqual([m, url, 401, 'UNAUTHENTICATED']);
    }
  });

  it('EXP-06 : jeton signé par une autre clé, jeton du realm des locataires, compte inconnu ou sans rôle : refusés', async () => {
    const faux = await requete(b.serveur, 'GET', '/api/v1/changes', { jeton: jwt(S.alice, { signataire: autre }) });
    expect(faux.statut).toBe(401);
    const loc = await requete(b.serveur, 'GET', '/api/v1/changes', { jeton: jwt(S.alice, { iss: ISS_L }) });
    expect([loc.statut, loc.corps['code']]).toEqual([403, 'FORBIDDEN']);
    const inconnu = await get(`inconnu-${suffixe}`, '/api/v1/changes');
    expect([inconnu.statut, inconnu.corps['code']]).toEqual([403, 'ACCOUNT_NOT_PROVISIONED']);
    const vide = await get(S.vide, '/api/v1/changes');
    expect([vide.statut, vide.corps['code']]).toEqual([403, 'FORBIDDEN']);
  });

  it('EXP-06 : les droits de contracts/droits.yaml, rôle par rôle, route par route', async () => {
    // [route] → comptes qui doivent être refusés (403 FORBIDDEN) ; les autres passent la garde.
    const refuses = (m: string, url: string): string[] => {
      const tous = [S.alice, S.op, S.aud, S.sup, S.vide];
      if (url.endsWith('/changes') && m === 'GET') return [S.sup, S.vide];
      if (m === 'GET') return [S.sup, S.vide];
      if (/\/(evaluation|actions\/annuler)$/.test(url) || (m === 'POST' && url.endsWith('/changes')))
        return [S.aud, S.sup, S.vide];
      if (/\/(preproduction-proof|actions\/ouvrir_essai|actions\/echouer_essai)$/.test(url))
        return [S.aud, S.sup, S.vide];
      return tous.filter((x) => x !== S.alice); // approuver*, refuser, declencher, terminer, revenir, gel
    };
    for (const [m, url] of ROUTES) {
      const attendus = refuses(m, url);
      for (const compte of [S.alice, S.op, S.aud, S.sup, S.vide]) {
        await b.viderDebit();
        const r = await requete(b.serveur, m, url, {
          jeton: jwt(compte),
          ...(m === 'POST' ? { corps: {} } : {}),
        });
        if (attendus.includes(compte))
          expect([m, url, compte === S.alice ? 'alice' : compte, r.statut, r.corps['code']]).toEqual([
            m,
            url,
            compte === S.alice ? 'alice' : compte,
            403,
            'FORBIDDEN',
          ]);
        else {
          expect(r.statut, `${m} ${url} ${compte} : ${String(r.corps['code'])}`).not.toBe(403);
          expect(r.statut, `${m} ${url} ${compte}`).toBeLessThan(500);
        }
      }
    }
  });

  it('API-04 : toute écriture exige Idempotency-Key (UUID)', async () => {
    const sans = await post(S.alice, '/api/v1/changes', NOUVEAU(), null);
    expect([sans.statut, sans.corps['code']]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    const mauvaise = await post(S.alice, '/api/v1/changes', NOUVEAU(), 'pas-un-uuid');
    expect([mauvaise.statut, mauvaise.corps['code']]).toEqual([400, 'IDEMPOTENCY_KEY_INVALID']);
    const gel = await post(S.alice, '/api/v1/freezes', {}, null);
    expect([gel.statut, gel.corps['code']]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
  });

  it('EXP-06 : la session du compte de secours (ou apparentée) ne décide pas d’un changement', async () => {
    const r = await post(S.secours, '/api/v1/changes', NOUVEAU());
    expect([r.statut, r.corps['code']]).toEqual([403, 'CHANGE_BREAK_GLASS_REFUSED']);
    expect((await get(S.secours, '/api/v1/changes')).statut).toBe(200);
  });
});

describe('EXP-05, EXP-06 — parcours par les routes, identité tirée du compte authentifié', () => {
  it('EXP-06 : demande → évaluation → essai → preuve → approbation → déclenchement → conclusion, lisible et tracé', async () => {
    const d = await post(S.op, '/api/v1/changes', NOUVEAU());
    expect(d.statut).toBe(201);
    const id = String(d.corps['id']);
    expect(d.entetes['location']).toBe(`/api/v1/changes/${id}`);
    expect(d.corps).toMatchObject({ demandeur: `oidc:${S.op}`, etat: 'DEMANDEE', urgent: false });
    expect(String(d.corps['empreinte'])).toMatch(/^sha256:[0-9a-f]{64}$/);
    // Ni approbation ni déclenchement avant la pré-production.
    expect((await post(S.alice, `/api/v1/changes/${id}/actions/approuver`)).statut).toBe(409);
    expect((await post(S.alice, `/api/v1/changes/${id}/actions/declencher`)).statut).toBe(409);
    expect((await post(S.op, `/api/v1/changes/${id}/evaluation`, EVALUATION('moyen'))).corps).toEqual({
      etat: 'EVALUEE',
    });
    await post(S.op, `/api/v1/changes/${id}/actions/ouvrir_essai`);
    const p = await post(S.op, `/api/v1/changes/${id}/preproduction-proof`, PREUVE);
    expect(p.statut).toBe(201);
    const a = await post(S.alice, `/api/v1/changes/${id}/actions/approuver`);
    expect([a.statut, a.corps]).toEqual([200, { approbations: 1, requises: 1, etat: 'APPROUVEE' }]);
    // Le déclenchement est une décision de super-administrateur : l'opérateur est refusé.
    expect((await post(S.op, `/api/v1/changes/${id}/actions/declencher`)).statut).toBe(403);
    expect((await post(S.bob, `/api/v1/changes/${id}/actions/declencher`)).corps).toEqual({ etat: 'EN_PRODUCTION' });
    expect((await post(S.bob, `/api/v1/changes/${id}/actions/terminer`)).corps).toEqual({ etat: 'APPLIQUEE' });

    const l = await get(S.aud, `/api/v1/changes/${id}`);
    expect(l.statut).toBe(200);
    expect(l.corps).toMatchObject({
      etat: 'APPLIQUEE',
      demandeur: `oidc:${S.op}`,
      declenchePar: `oidc:${S.bob}`,
      approbations: [{ approuvePar: `oidc:${S.alice}` }],
      preuves: [{ grappe: 'c5-preprod' }],
    });
    const liste = await get(S.aud, '/api/v1/changes?etat=APPLIQUEE&limite=200');
    expect((liste.corps['elements'] as { id: string }[]).map((e) => e.id)).toContain(id);
    expect((await get(S.aud, '/api/v1/changes?etat=INCONNU')).statut).toBe(400);
    const audit = await b.pool.query<{ action: string; auteur: string }>(
      'SELECT action, auteur FROM journal_audit WHERE ressource = $1 ORDER BY numero',
      [`changement/${id}`],
    );
    expect(audit.rows.map((x) => x.action)).toContain('changement.declencher');
    expect(await verifierJournalChangements(b.pool)).toBeNull();
  });

  it('ENG-10 : l’identité ne vient jamais du corps — demandeur, approbateur et rôle fournis sont refusés', async () => {
    for (const faux of [
      { demandeur: 'oidc:alice' },
      { approuvePar: `oidc:${S.alice}` },
      { approbateurId: randomUUID() },
      { roleApprobateur: 'super_administrateur' },
    ]) {
      const d = await post(S.op, '/api/v1/changes', { ...NOUVEAU(), ...faux });
      expect([d.statut, d.corps['code']]).toEqual([400, 'VALIDATION_FAILED']);
    }
    const id = await jusquaPreproduction(S.op);
    for (const faux of [
      { approuvePar: `oidc:${S.alice}` },
      { approbateurId: randomUUID() },
      { role: 'super_administrateur' },
    ]) {
      const r = await post(S.bob, `/api/v1/changes/${id}/actions/approuver`, faux);
      expect([r.statut, r.corps['code']]).toEqual([400, 'VALIDATION_FAILED']);
    }
    const l = await get(S.aud, `/api/v1/changes/${id}`);
    expect(l.corps['approbations']).toEqual([]);
    // La demande enregistre bien le compte authentifié, pas un autre.
    expect(l.corps['demandeur']).toBe(`oidc:${S.op}`);
  });

  it('ENG-10 : le demandeur ne s’approuve pas, ni par la voie simple ni par la voie renforcée ; un autre super-administrateur le peut', async () => {
    const id = await jusquaPreproduction(S.chef); // demandeur super-administrateur
    const soi = await post(S.chef, `/api/v1/changes/${id}/actions/approuver`);
    expect([soi.statut, soi.corps['code']]).toEqual([403, 'CHANGE_SELF_APPROVAL']);
    const soiRenforce = await post(S.chef, `/api/v1/changes/${id}/enhanced-approval`);
    expect([soiRenforce.statut, soiRenforce.corps['code']]).toEqual([403, 'CHANGE_SELF_APPROVAL']);
    const refus = await post(S.chef, `/api/v1/changes/${id}/actions/refuser`, { motif: 'je me refuse' });
    expect([refus.statut, refus.corps['code']]).toEqual([403, 'CHANGE_SELF_APPROVAL']);
    expect((await get(S.aud, `/api/v1/changes/${id}`)).corps['approbations']).toEqual([]);
    expect((await post(S.alice, `/api/v1/changes/${id}/actions/approuver`)).corps).toMatchObject({ etat: 'APPROUVEE' });
  });

  it('EXP-06 : refus avec motif obligatoire ; annulation ; transitions interdites en 409 ; identifiants inconnus en 404', async () => {
    const id = await jusquaPreproduction(S.op);
    const sansMotif = await post(S.alice, `/api/v1/changes/${id}/actions/refuser`);
    expect([sansMotif.statut, sansMotif.corps['code']]).toEqual([422, 'VALIDATION_FAILED']);
    expect(
      (await post(S.alice, `/api/v1/changes/${id}/actions/refuser`, { motif: 'risque non maîtrisé' })).corps,
    ).toEqual({
      etat: 'REFUSEE',
    });
    const encore = await post(S.alice, `/api/v1/changes/${id}/actions/approuver`);
    expect([encore.statut, encore.corps['code']]).toEqual([409, 'CHANGE_TRANSITION_FORBIDDEN']);
    const nouveau = String((await post(S.op, '/api/v1/changes', NOUVEAU())).corps['id']);
    expect((await post(S.op, `/api/v1/changes/${nouveau}/actions/annuler`, { motif: 'abandonné' })).corps).toEqual({
      etat: 'ANNULEE',
    });
    const inexistant = await get(S.aud, '/api/v1/changes/0190a0b0-0000-7000-8000-0000000000aa');
    expect([inexistant.statut, inexistant.corps['code']]).toEqual([404, 'CHANGE_NOT_FOUND']);
    expect((await get(S.aud, '/api/v1/changes/pas-un-id')).statut).toBe(404);
    expect((await post(S.alice, '/api/v1/changes/pas-un-id/actions/declencher')).statut).toBe(404);
  });

  it('EXP-05, TST-39 : la preuve saisie est refusée par la base si elle est incohérente (retour arrière, versions, machines, grappe)', async () => {
    const d = await post(S.op, '/api/v1/changes', NOUVEAU());
    const id = String(d.corps['id']);
    await post(S.op, `/api/v1/changes/${id}/evaluation`, EVALUATION());
    // Preuve hors essai : refusée.
    expect((await post(S.op, `/api/v1/changes/${id}/preproduction-proof`, PREUVE)).statut).toBe(409);
    await post(S.op, `/api/v1/changes/${id}/actions/ouvrir_essai`);
    const cas: [string, Record<string, unknown>, number, string][] = [
      ['retour arrière différent', { ...PREUVE, etatApresRetour: H('3') }, 422, 'CHANGE_ROLLBACK_NOT_IDENTICAL'],
      ['versions différentes', { ...PREUVE, versionsPreprod: H('b') }, 422, 'CHANGE_VERSIONS_DIFFER'],
      ['aucun effet', { ...PREUVE, etatApresChangement: H('1') }, 422, 'CHANGE_NO_EFFECT'],
      ['machines non prêtes', { ...PREUVE, noeudsPrets: 2 }, 422, 'CHANGE_PREPRODUCTION_INCOMPLETE'],
    ];
    for (const [nom, corps, statut, code] of cas) {
      const r = await post(S.op, `/api/v1/changes/${id}/preproduction-proof`, corps);
      expect([nom, r.statut, r.corps['code']]).toEqual([nom, statut, code]);
    }
    // Grappe d'essai partagée ou nom sans « preprod » : refusés (jamais acceptés, jamais une panne).
    for (const grappe of ['souverain-grappe-essai', 'production']) {
      const r = await post(S.op, `/api/v1/changes/${id}/preproduction-proof`, { ...PREUVE, grappe });
      expect([grappe, r.statut, r.corps['code']]).toEqual([grappe, 422, 'CHANGE_PREPRODUCTION_CLUSTER_INVALID']);
    }
    expect((await get(S.aud, `/api/v1/changes/${id}`)).corps['etat']).toBe('ESSAI_PREPROD');
  });
});

describe('EXP-06 — approbation renforcée, gel, idempotence, rôle relu en base', () => {
  it('EXP-06 : urgence ou risque élevé — la voie simple est refusée, la voie renforcée exige deux comptes distincts', async () => {
    for (const o of [{ urgent: true }, { risque: 'critique' }]) {
      const id = await jusquaPreproduction(S.op, o);
      const simple = await post(S.alice, `/api/v1/changes/${id}/actions/approuver`);
      expect([simple.statut, simple.corps['code']]).toEqual([409, 'CHANGE_ENHANCED_APPROVAL_REQUIRED']);
      const un = await post(S.alice, `/api/v1/changes/${id}/enhanced-approval`);
      expect([un.statut, un.corps]).toEqual([200, { approbations: 1, requises: 2, etat: 'PREPROD_REUSSIE' }]);
      const deux = await post(S.alice, `/api/v1/changes/${id}/enhanced-approval`);
      expect([deux.statut, deux.corps['code']]).toEqual([409, 'CHANGE_ALREADY_APPROVED']);
      // Un opérateur n'a pas le droit renforcé ; un seul approbateur ne déclenche pas.
      expect((await post(S.op, `/api/v1/changes/${id}/enhanced-approval`)).statut).toBe(403);
      const tot = await post(S.bob, `/api/v1/changes/${id}/actions/declencher`);
      expect([tot.statut, tot.corps['code']]).toEqual([409, 'CHANGE_APPROVAL_REQUIRED']);
      const fin = await post(S.bob, `/api/v1/changes/${id}/enhanced-approval`);
      expect([fin.statut, fin.corps]).toEqual([200, { approbations: 2, requises: 2, etat: 'APPROUVEE' }]);
      const l = await get(S.aud, `/api/v1/changes/${id}`);
      expect((l.corps['approbations'] as { approuvePar: string }[]).map((x) => x.approuvePar).sort()).toEqual(
        [`oidc:${S.alice}`, `oidc:${S.bob}`].sort(),
      );
    }
  });

  it('EXP-06 : un gel déclaré par un super-administrateur refuse l’évaluation non urgente dans sa période', async () => {
    const m = Date.now();
    const periode = {
      debut: new Date(m + 30 * 86_400_000).toISOString(),
      fin: new Date(m + 31 * 86_400_000).toISOString(),
    };
    expect((await post(S.op, '/api/v1/freezes', { ...periode, motif: 'gel de fin d’année' })).statut).toBe(403);
    const g = await post(S.alice, '/api/v1/freezes', { ...periode, motif: 'gel de fin d’année' });
    expect(g.statut).toBe(201);
    const ligne = await b.pool.query<{ declare_par: string }>(
      'SELECT declare_par FROM gels_changements WHERE id = $1',
      [g.corps['id']],
    );
    expect(ligne.rows[0]?.declare_par).toBe(`oidc:${S.alice}`);
    expect((await post(S.alice, '/api/v1/freezes', { ...periode, motif: 'x', declarePar: 'oidc:bob' })).statut).toBe(
      400,
    );
    const id = String((await post(S.op, '/api/v1/changes', NOUVEAU())).corps['id']);
    const dedans = await post(S.op, `/api/v1/changes/${id}/evaluation`, {
      ...EVALUATION(),
      fenetre: {
        debut: new Date(m + 30.2 * 86_400_000).toISOString(),
        fin: new Date(m + 30.4 * 86_400_000).toISOString(),
      },
    });
    expect([dedans.statut, dedans.corps['code']]).toEqual([409, 'CHANGE_FREEZE']);
    const mal = await post(S.alice, '/api/v1/freezes', { debut: 'pas-une-date-Z', fin: periode.fin, motif: 'gel' });
    expect(mal.statut).toBe(400);
  });

  it('API-04 : même clé et même corps — réponse rejouée, un seul effet ; même clé et autre corps — 422', async () => {
    const k = randomUUID();
    const d1 = await post(S.op, '/api/v1/changes', NOUVEAU(), k);
    const corps = NOUVEAU();
    const k2 = randomUUID();
    const a = await post(S.op, '/api/v1/changes', corps, k2);
    const rejoue = await post(S.op, '/api/v1/changes', corps, k2);
    expect([a.statut, rejoue.statut]).toEqual([201, 201]);
    expect(rejoue.entetes['idempotent-replayed']).toBe('true');
    expect(rejoue.corps['id']).toBe(a.corps['id']);
    const n = await b.pool.query('SELECT 1 FROM changements WHERE empreinte = $1', [corps['empreinte']]);
    expect(n.rowCount).toBe(1);
    const autreCorps = await post(S.op, '/api/v1/changes', NOUVEAU(), k);
    expect([d1.statut, autreCorps.statut, autreCorps.corps['code']]).toEqual([201, 422, 'IDEMPOTENCY_KEY_REUSED']);
    // Une approbation rejouée ne compte qu'une fois.
    const id = await jusquaPreproduction(S.op, { urgent: true });
    const k3 = randomUUID();
    const p1 = await post(S.alice, `/api/v1/changes/${id}/enhanced-approval`, {}, k3);
    const p2 = await post(S.alice, `/api/v1/changes/${id}/enhanced-approval`, {}, k3);
    expect([p1.statut, p2.statut, p2.corps['approbations']]).toEqual([200, 200, 1]);
    expect(p2.entetes['idempotent-replayed']).toBe('true');
    // La même clé sur un autre changement n'est pas un rejeu : refusée.
    const autre = await jusquaPreproduction(S.op, { urgent: true });
    expect((await post(S.alice, `/api/v1/changes/${autre}/enhanced-approval`, {}, k3)).statut).toBe(422);
  });

  it('EXP-06 : le rôle de l’approbateur est relu en base — un super-administrateur dont le rôle est retiré n’approuve plus', async () => {
    const id = await jusquaPreproduction(S.op);
    const admin = await b.proprietaire.connect();
    try {
      await admin.query('SET session_replication_role = replica'); // retrait fait par l'administrateur de la base
      await admin.query(
        `UPDATE appartenances SET supprime_le = now()
          WHERE role = 'super_administrateur' AND utilisateur_id = (SELECT id FROM utilisateurs WHERE sujet_oidc = $1)`,
        [S.retire],
      );
    } finally {
      await admin.query('SET session_replication_role = origin');
      admin.release();
    }
    const r = await post(S.retire, `/api/v1/changes/${id}/actions/approuver`);
    expect([r.statut, r.corps['code']]).toEqual([403, 'FORBIDDEN']);
    expect((await get(S.aud, `/api/v1/changes/${id}`)).corps['approbations']).toEqual([]);
  });
});
