/** T1-08 — règles transverses de l'API (API-02 à API-05), sur le serveur réel, PostgreSQL et Valkey réels. */
import { randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { formeValide } from '../../apps/api/src/domaine/jetons-api.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { LimiteurDebit } from '../../apps/api/src/http/debit.js';
import { lireCurseur, signerCurseur } from '../../apps/api/src/http/pagination.js';
import { enProbleme } from '../../apps/api/src/http/problemes.js';
import { controlerConfig } from '../../apps/api/src/http/serveur.js';
import { politiqueSortie } from '../../apps/api/src/http/sortie.js';
import { controlerRegistre, entetesVersion, VERSIONS } from '../../apps/api/src/http/versions.js';
import { banc, requete, type Banc, type Locataire } from './api-base.js';

let b: Banc;
let a: Locataire;
let z: Locataire;
beforeAll(async () => {
  b = await banc();
  a = await b.locataire();
  z = await b.locataire();
}, 120_000);
afterAll(async () => b.fermer());

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const nouveauJeton = (nom = 'ci', portees = ['taches:lire']) => ({ nom, portees, dureeJours: 30 });
const jetons = (l: Locataire) => `/api/v1/organizations/${l.organisationId}/api-tokens`;

describe('API-02 — Problem Details (RFC 9457) avec code stable et corrélation', () => {
  it('API-02 : une route inconnue répond problem+json, code stable, traceId égal à X-Correlation-Id', async () => {
    const r = await requete(b.serveur, 'GET', '/api/v1/inconnue', { jeton: a.jeton });
    expect(r.statut).toBe(404);
    expect(r.entetes['content-type']).toMatch(/^application\/problem\+json/);
    expect(r.corps).toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      type: 'urn:souverainnet:probleme:not-found',
      title: 'Not Found',
    });
    expect(r.corps['traceId']).toBe(r.entetes['x-correlation-id']);
    expect(r.corps['traceId']).toMatch(/^[0-9a-f]{32}$/);
  });

  it('API-02 : un identifiant de corrélation bien formé est repris ; un identifiant malformé est remplacé', async () => {
    const id = randomBytes(16).toString('hex');
    const ok = await requete(b.serveur, 'GET', `/api/v1/organizations/${a.organisationId}`, {
      jeton: a.jeton,
      entetes: { 'x-correlation-id': id },
    });
    expect(ok.statut).toBe(200);
    expect(ok.entetes['x-correlation-id']).toBe(id);
    const tp = await requete(b.serveur, 'GET', '/api/v1/x', {
      entetes: { traceparent: `00-${id}-0123456789abcdef-01` },
    });
    expect(tp.corps['traceId']).toBe(id);
    const ko = await requete(b.serveur, 'GET', '/api/v1/x', { entetes: { 'x-correlation-id': 'abc\r\ninjecte' } });
    expect(ko.entetes['x-correlation-id']).toMatch(/^[0-9a-f]{32}$/);
    expect(ko.entetes['x-correlation-id']).not.toContain('injecte');
  });

  it('API-02 : authentification absente ou jeton invalide — 401 au format problème', async () => {
    const sans = await requete(b.serveur, 'GET', `/api/v1/organizations/${a.organisationId}`);
    expect(sans).toMatchObject({ statut: 401, corps: { code: 'UNAUTHENTICATED' } });
    const faux = await requete(b.serveur, 'GET', `/api/v1/organizations/${a.organisationId}`, {
      jeton: `snk_${'0'.repeat(72)}`,
    });
    expect(faux).toMatchObject({ statut: 401, corps: { code: 'TOKEN_INVALID' } });
  });

  it('API-02 : JSON mal formé 400, type de contenu 415, champ inconnu 400 avec chemin, secret 422', async () => {
    const mal = await requete(b.serveur, 'POST', jetons(a), { jeton: a.jeton, corps: '{"nom":' });
    expect(mal).toMatchObject({ statut: 400, corps: { code: 'MALFORMED_JSON' } });
    const poison = await requete(b.serveur, 'POST', jetons(a), {
      jeton: a.jeton,
      corps: '{"__proto__":{"x":1},"nom":"p","portees":["taches:lire"],"dureeJours":1}',
    });
    expect(poison).toMatchObject({ statut: 400, corps: { code: 'MALFORMED_JSON' } });
    const type = await requete(b.serveur, 'POST', jetons(a), {
      jeton: a.jeton,
      corps: 'nom=x',
      entetes: { 'content-type': 'text/plain' },
    });
    expect(type).toMatchObject({ statut: 415, corps: { code: 'UNSUPPORTED_MEDIA_TYPE' } });
    const champ = await requete(b.serveur, 'POST', jetons(a), {
      jeton: a.jeton,
      corps: { ...nouveauJeton(), extra: 1 },
    });
    expect(champ).toMatchObject({ statut: 400, corps: { code: 'VALIDATION_FAILED' } });
    expect(champ.corps['erreurs']).toEqual(
      expect.arrayContaining([expect.objectContaining({ chemin: '/extra', code: 'ADDITIONAL_PROPERTIES' })]),
    );
    const jwt = `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(12)}`;
    const secret = await requete(b.serveur, 'POST', jetons(a), { jeton: a.jeton, corps: nouveauJeton(jwt) });
    expect(secret).toMatchObject({ statut: 422, corps: { code: 'SECRET_REFUSED' } });
    expect(JSON.stringify(secret.corps)).not.toContain(jwt);
  });

  it('API-02 : une erreur inattendue devient 500 INTERNAL sans message, trace ni nom de contrainte', () => {
    const p = enProbleme(
      Object.assign(new Error('relation "jetons_api" mot de passe=hunter2'), { code: '42P01' }),
      'f'.repeat(32),
    );
    expect(p).toEqual({
      type: 'urn:souverainnet:probleme:internal',
      title: 'Internal Server Error',
      status: 500,
      code: 'INTERNAL',
      traceId: 'f'.repeat(32),
    });
    expect(() => new ErreurMetier('minuscule', 400, 'x')).toThrow();
    expect(() => new ErreurMetier('OK_CODE', 200, 'x')).toThrow();
  });
});

describe('API-03 — curseurs signés, filtres explicites, horodatages ISO 8601', () => {
  it('API-03 : pagination complète par curseur, sans doublon ni perte, horodatages ISO 8601 en UTC', async () => {
    const l = await b.locataire();
    for (let i = 0; i < 7; i++) await b.jetonDe(l, ['taches:lire']);
    const vus: string[] = [];
    let suivant: string | null = null;
    let pages = 0;
    do {
      const url = `${jetons(l)}?limite=3${suivant === null ? '' : `&curseur=${encodeURIComponent(suivant)}`}`;
      const r = await requete(b.serveur, 'GET', url, { jeton: l.jeton });
      expect(r.statut).toBe(200);
      const el = r.corps['elements'] as { id: string; creeLe: string; expireLe: string }[];
      for (const e of el) {
        expect(e.creeLe).toMatch(ISO);
        expect(e.expireLe).toMatch(ISO);
      }
      vus.push(...el.map((e) => e.id));
      suivant = r.corps['suivant'] as string | null;
      pages++;
    } while (suivant !== null);
    expect(pages).toBe(3);
    expect(vus).toHaveLength(8);
    expect(new Set(vus).size).toBe(8);
    expect([...vus].sort()).toEqual(vus);
  });

  it('API-03 : curseur altéré, d’un autre filtre, d’un autre appelant ou expiré — 400 CURSOR_INVALID', async () => {
    const l = await b.locataire();
    for (let i = 0; i < 3; i++) await b.jetonDe(l, ['taches:lire']);
    const p1 = await requete(b.serveur, 'GET', `${jetons(l)}?limite=1&actif=true`, { jeton: l.jeton });
    const c = String(p1.corps['suivant']);
    // Avant-dernier caractère remplacé par un caractère DIFFÉRENT (le tester sur lui, pas sur le dernier).
    const altere = `${c.slice(0, -2)}${c.at(-2) === 'A' ? 'B' : 'A'}${c.slice(-1)}`;
    expect(altere).not.toBe(c);
    for (const [nom, url, jeton] of [
      ['altéré', `${jetons(l)}?limite=1&actif=true&curseur=${altere}`, l.jeton],
      ['autre filtre', `${jetons(l)}?limite=1&actif=false&curseur=${c}`, l.jeton],
      ['sans filtre', `${jetons(l)}?limite=1&curseur=${c}`, l.jeton],
      ['autre appelant', `${jetons(l)}?limite=1&actif=true&curseur=${c}`, await b.jetonDe(l, ['jetons:gerer'])],
      ['charge vide', `${jetons(l)}?curseur=v1.k1..x`, l.jeton],
    ] as const) {
      const r = await requete(b.serveur, 'GET', url, { jeton });
      expect(r.corps['code'], nom).toBe('CURSOR_INVALID');
      expect(r.statut, nom).toBe(400);
    }
    const t = { courante: { id: 'k1', cle: randomBytes(32) } };
    const lien = { principal: 'p', filtre: {}, tri: 'id' };
    const s = signerCurseur(t, lien, ['x'], Date.UTC(2026, 0, 1));
    expect(lireCurseur(t, s, lien, Date.UTC(2026, 0, 1, 23))).toEqual(['x']);
    expect(() => lireCurseur(t, s, lien, Date.UTC(2026, 0, 2, 1))).toThrow('curseur invalide');
    // Rotation : un curseur signé par la clé précédente reste lisible.
    expect(
      lireCurseur(
        { courante: { id: 'k2', cle: randomBytes(32) }, precedentes: [t.courante] },
        s,
        lien,
        Date.UTC(2026, 0, 1, 1),
      ),
    ).toEqual(['x']);
  });

  it('API-03 : filtre inconnu, paramètre répété, valeur hors domaine, limite hors bornes — refusés', async () => {
    const cas: [string, number, string][] = [
      [`${jetons(a)}?tri=nom`, 400, 'FILTER_UNKNOWN'],
      [`${jetons(a)}?__proto__=x`, 400, 'FILTER_UNKNOWN'],
      [`${jetons(a)}?actif=true&actif=false`, 400, 'VALIDATION_FAILED'],
      [`${jetons(a)}?actif=peut-etre`, 400, 'VALIDATION_FAILED'],
      [`${jetons(a)}?limite=0`, 400, 'VALIDATION_FAILED'],
      [`${jetons(a)}?limite=201`, 400, 'VALIDATION_FAILED'],
      ['/api/v1/jobs?etat=FINIE', 400, 'VALIDATION_FAILED'],
    ];
    for (const [url, statut, code] of cas) {
      const r = await requete(b.serveur, 'GET', url, { jeton: a.jeton });
      expect({ url, statut: r.statut, code: r.corps['code'] }).toEqual({ url, statut, code });
    }
  });
});

describe('API-04 — Idempotency-Key obligatoire, 202 et tâche suivie', () => {
  it('API-04 : une écriture sans Idempotency-Key, ou avec une clé qui n’est pas un UUID, est refusée sans effet', async () => {
    const avant = await b.pool.query('SELECT count(*)::int AS n FROM jetons_api');
    const sans = await requete(b.serveur, 'POST', jetons(a), { jeton: a.jeton, corps: nouveauJeton(), cle: null });
    expect(sans).toMatchObject({ statut: 400, corps: { code: 'IDEMPOTENCY_KEY_REQUIRED' } });
    const mal = await requete(b.serveur, 'POST', jetons(a), {
      jeton: a.jeton,
      corps: nouveauJeton(),
      cle: 'pas-un-uuid',
    });
    expect(mal).toMatchObject({ statut: 400, corps: { code: 'IDEMPOTENCY_KEY_INVALID' } });
    const apres = await b.pool.query('SELECT count(*)::int AS n FROM jetons_api');
    expect(apres.rows).toEqual(avant.rows);
  });

  it('API-04 et E-22 : même clé, même corps — même réponse, rejouée, un seul effet ; le jeton n’est jamais remontré', async () => {
    const cle = randomUUID();
    const un = await requete(b.serveur, 'POST', jetons(a), { jeton: a.jeton, corps: nouveauJeton('rejeu'), cle });
    expect(un.statut).toBe(201);
    expect(formeValide(String(un.corps['jeton']))).toBe(true);
    expect(un.entetes['location']).toBe(
      `/api/v1/organizations/${a.organisationId}/api-tokens/${String(un.corps['id'])}`,
    );
    const deux = await requete(b.serveur, 'POST', jetons(a), { jeton: a.jeton, corps: nouveauJeton('rejeu'), cle });
    expect(deux.statut).toBe(201);
    expect(deux.entetes['idempotent-replayed']).toBe('true');
    expect({ ...deux.corps, jeton: undefined }).toEqual({ ...un.corps, jeton: undefined });
    expect(deux.corps['jeton']).toBe('[masqué]');
    const n = await b.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM jetons_api WHERE nom = 'rejeu'");
    expect(n.rows[0]?.n).toBe(1);
  });

  it('API-04 et E-22 : même clé, autre corps — 422 ; même clé dans deux organisations — effets indépendants', async () => {
    const cle = randomUUID();
    expect(
      (await requete(b.serveur, 'POST', jetons(a), { jeton: a.jeton, corps: nouveauJeton('k1'), cle })).statut,
    ).toBe(201);
    const autre = await requete(b.serveur, 'POST', jetons(a), { jeton: a.jeton, corps: nouveauJeton('k2'), cle });
    expect(autre).toMatchObject({ statut: 422, corps: { code: 'IDEMPOTENCY_KEY_REUSED' } });
    const ailleurs = await requete(b.serveur, 'POST', jetons(z), { jeton: z.jeton, corps: nouveauJeton('k1'), cle });
    expect(ailleurs.statut).toBe(201);
    expect(ailleurs.entetes['idempotent-replayed']).toBeUndefined();
  });

  it('API-04 et E-22 : 50 requêtes parallèles avec la même clé — un seul effet, aucune réponse 5xx', async () => {
    await b.viderDebit();
    const cle = randomUUID();
    const r = await Promise.all(
      Array.from({ length: 50 }, () =>
        requete(b.serveur, 'POST', jetons(a), { jeton: a.jeton, corps: nouveauJeton('parallele'), cle }),
      ),
    );
    const statuts = r.map((x) => x.statut);
    // 409 : même clé en cours ; 429 : la rafale dépasse le seau d'écriture (20) — aucun des deux n'a d'effet.
    expect(statuts.every((s) => s === 201 || s === 409 || s === 429)).toBe(true);
    expect(r.filter((x) => x.statut === 409).every((x) => x.corps['code'] === 'IDEMPOTENCY_IN_PROGRESS')).toBe(true);
    expect(r.filter((x) => x.statut === 429).every((x) => x.corps['code'] === 'RATE_LIMITED')).toBe(true);
    expect(statuts.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);
    expect(r.filter((x) => x.statut === 201 && x.entetes['idempotent-replayed'] === undefined)).toHaveLength(1);
    const n = await b.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM jetons_api WHERE nom = 'parallele'");
    expect(n.rows[0]?.n).toBe(1);
  });

  it('API-04 et E-22 : une réponse est conservée 24 h puis la clé resservit ; la purge retire les anciennes', async () => {
    const { purgerIdempotence } = await import('../../apps/api/src/donnees/idempotence.js');
    const l = await b.locataire();
    const cle = randomUUID();
    const corps = nouveauJeton('conservation');
    expect((await requete(b.serveur, 'POST', jetons(l), { jeton: l.jeton, corps, cle })).statut).toBe(201);
    // 23 h plus tard : toujours rejouée.
    await b.proprietaire.query("UPDATE idempotence SET cree_le = now() - interval '23 hours' WHERE cle = $1", [cle]);
    expect(
      (await requete(b.serveur, 'POST', jetons(l), { jeton: l.jeton, corps, cle })).entetes['idempotent-replayed'],
    ).toBe('true');
    // 25 h plus tard : la clé est libre, nouvel effet.
    await b.proprietaire.query("UPDATE idempotence SET cree_le = now() - interval '25 hours' WHERE cle = $1", [cle]);
    const neuf = await requete(b.serveur, 'POST', jetons(l), { jeton: l.jeton, corps, cle });
    expect(neuf.statut).toBe(201);
    expect(neuf.entetes['idempotent-replayed']).toBeUndefined();
    const n = await b.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM jetons_api WHERE nom = 'conservation' AND organisation_id = $1",
      [l.organisationId],
    );
    expect(n.rows[0]?.n).toBe(2);
    // Purge : une réponse de plus de 24 h disparaît, une récente reste.
    await b.proprietaire.query("UPDATE idempotence SET cree_le = now() - interval '25 hours' WHERE cle = $1", [cle]);
    const recente = randomUUID();
    await requete(b.serveur, 'POST', jetons(l), { jeton: l.jeton, corps: nouveauJeton('recente'), cle: recente });
    expect(await purgerIdempotence(b.pool)).toBeGreaterThanOrEqual(1);
    const reste = await b.pool.query<{ cle: string }>('SELECT cle FROM idempotence WHERE cle = ANY($1)', [
      [cle, recente],
    ]);
    expect(reste.rows.map((x) => x.cle)).toEqual([recente]);
  });

  it('API-04 : opération longue — 202, Location vers la tâche, tâche suivie jusqu’à son terme', async () => {
    const { executerSuivante } = await import('../../apps/api/src/domaine/taches.js');
    const { executantEssaiCrochet } = await import('../../apps/api/src/http/serveur.js');
    const l = await b.locataire();
    // Le crochet est créé directement (destination contrôlée dans crochets.test.ts).
    const crochet = await transaction(b.proprietaire, async (c) => {
      const r = await c.query<{ id: string }>(
        "INSERT INTO crochets (organisation_id, url, types) VALUES ($1, 'https://exemple.bni/c', '{crochet.*}') RETURNING id",
        [l.organisationId],
      );
      const id = r.rows[0]?.id ?? '';
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation, organisation_id) VALUES ('crochet', $1, 1, 'crochet.cree', '{}', 'x', $2)",
        [id, l.organisationId],
      );
      return id;
    });
    const r = await requete(b.serveur, 'POST', `/api/v1/webhooks/${crochet}/actions/essayer`, { jeton: l.jeton });
    expect(r.statut).toBe(202);
    expect(r.corps).toMatchObject({ etat: 'EN_FILE', ressourceId: crochet });
    expect(r.entetes['location']).toBe(`/api/v1/jobs/${String(r.corps['tacheId'])}`);
    const lue = await requete(b.serveur, 'GET', String(r.entetes['location']), { jeton: l.jeton });
    expect(lue).toMatchObject({ statut: 200, corps: { etat: 'EN_FILE', type: 'crochet.essai' } });
    expect(await executerSuivante(b.pool, { 'crochet.essai': executantEssaiCrochet })).toBe(r.corps['tacheId']);
    const finie = await requete(b.serveur, 'GET', String(r.entetes['location']), { jeton: l.jeton });
    expect(finie.corps['etat']).toBe('REUSSIE');
    const liste = await requete(b.serveur, 'GET', '/api/v1/jobs?etat=REUSSIE&type=crochet.essai', { jeton: l.jeton });
    expect((liste.corps['elements'] as { id: string }[]).map((t) => t.id)).toEqual([r.corps['tacheId']]);
    // Cloisonnement : la tâche d'une autre organisation est introuvable.
    expect((await requete(b.serveur, 'GET', String(r.entetes['location']), { jeton: a.jeton })).statut).toBe(404);
    const ev = await b.pool.query<{ type: string }>(
      "SELECT type FROM evenements_sortants WHERE agregat_id = $1 AND type = 'crochet.essai'",
      [crochet],
    );
    expect(ev.rowCount).toBe(1);
  });
});

describe('API-05 — jetons à portée limitée, expirables, révocables ; limitation de débit ; versions', () => {
  it('API-05 : une portée absente est refusée (403) ; la ressource d’une autre organisation est introuvable (404)', async () => {
    const lecteur = await b.jetonDe(a, ['taches:lire']);
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: lecteur })).statut).toBe(200);
    const r = await requete(b.serveur, 'GET', jetons(a), { jeton: lecteur });
    expect(r).toMatchObject({ statut: 403, corps: { code: 'SCOPE_INSUFFICIENT' } });
    const autre = await requete(b.serveur, 'GET', jetons(z), { jeton: a.jeton });
    expect(autre).toMatchObject({ statut: 404, corps: { code: 'NOT_FOUND' } });
    expect(
      (await requete(b.serveur, 'GET', `/api/v1/organizations/${z.organisationId}`, { jeton: a.jeton })).statut,
    ).toBe(404);
  });

  it('API-05 : une révocation prend effet à la requête suivante et est définitive', async () => {
    const l = await b.locataire();
    const cree = await requete(b.serveur, 'POST', jetons(l), { jeton: l.jeton, corps: nouveauJeton('a-revoquer') });
    const j = String(cree.corps['jeton']);
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: j })).statut).toBe(200);
    const rev = await requete(b.serveur, 'POST', `${jetons(l)}/${String(cree.corps['id'])}/actions/revoquer`, {
      jeton: l.jeton,
    });
    expect(rev.statut).toBe(200);
    expect(rev.corps['revoqueLe']).toMatch(ISO);
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: j })).corps['code']).toBe('TOKEN_INVALID');
    const encore = await requete(b.serveur, 'POST', `${jetons(l)}/${String(cree.corps['id'])}/actions/revoquer`, {
      jeton: l.jeton,
    });
    expect(encore).toMatchObject({ statut: 404, corps: { code: 'TOKEN_NOT_FOUND' } });
    await expect(
      b.proprietaire.query('UPDATE jetons_api SET revoque_le = NULL, version = version + 1 WHERE id = $1', [
        cree.corps['id'],
      ]),
    ).rejects.toThrow('révoqué le reste');
  });

  it('API-05 : un jeton expiré, celui d’une organisation suspendue ou d’un créateur retiré est refusé', async () => {
    const l = await b.locataire();
    const j = await b.jetonDe(l, ['taches:lire']);
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: j })).statut).toBe(200);
    // Expiration (le propriétaire avance l'échéance, avec sa version et son événement).
    const id = (
      await b.pool.query<{ id: string }>(
        'SELECT id FROM jetons_api WHERE organisation_id = $1 ORDER BY id DESC LIMIT 1',
        [l.organisationId],
      )
    ).rows[0]?.id;
    await transaction(b.proprietaire, async (c) => {
      await c.query("UPDATE jetons_api SET expire_le = cree_le + interval '1 millisecond', version = 2 WHERE id = $1", [
        id,
      ]);
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('jeton_api', $1, 2, 'acces.jeton_expire', '{}', 'x')",
        [id],
      );
    });
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: j })).corps['code']).toBe('TOKEN_INVALID');
    // Organisation suspendue (ADM-08) : l'accès est coupé.
    const { changerEtatOrganisation } = await import('../../apps/api/src/domaine/organisations.js');
    await transaction(b.pool, (c) =>
      changerEtatOrganisation(c, { auteur: 'op', correlation: 'x' }, l.organisationId, 'SUSPENDUE'),
    );
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: l.jeton })).corps['code']).toBe(
      'ORGANIZATION_SUSPENDED',
    );
    await transaction(b.pool, (c) =>
      changerEtatOrganisation(c, { auteur: 'op', correlation: 'x' }, l.organisationId, 'ACTIVE'),
    );
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: l.jeton })).statut).toBe(200);
    // Créateur retiré de l'organisation : ses jetons cessent de fonctionner.
    await transaction(b.pool, async (c) => {
      await c.query('UPDATE utilisateurs SET version = version + 1 WHERE id = $1', [l.utilisateurId]);
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('utilisateur', $1, 2, 'utilisateur.role_retire', '{}', 'x')",
        [l.utilisateurId],
      );
      await c.query('UPDATE appartenances SET supprime_le = now() WHERE utilisateur_id = $1', [l.utilisateurId]);
    });
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: l.jeton })).corps['code']).toBe('TOKEN_INVALID');
  });

  it('API-05 : durée bornée — jamais sans échéance ni au-delà de 366 jours ; portée inconnue refusée', async () => {
    await b.viderDebit();
    for (const corps of [
      { nom: 'x', portees: ['taches:lire'] },
      { nom: 'x', portees: ['taches:lire'], dureeJours: 367 },
      { nom: 'x', portees: ['taches:lire'], dureeJours: 0 },
      { nom: 'x', portees: ['admin:tout'], dureeJours: 1 },
      { nom: 'x', portees: [], dureeJours: 1 },
    ])
      expect(
        (await requete(b.serveur, 'POST', jetons(a), { jeton: a.jeton, corps })).corps['code'],
        JSON.stringify(corps),
      ).toBe('VALIDATION_FAILED');
    await expect(
      transaction(b.proprietaire, async (c) => {
        await c.query(
          "INSERT INTO jetons_api (organisation_id, cree_par, nom, portees, empreinte, expire_le) VALUES ($1, $2, 'x', '{taches:lire}', $3, now() + interval '400 days')",
          [a.organisationId, a.utilisateurId, randomBytes(32)],
        );
      }),
    ).rejects.toThrow('check constraint');
  });

  it('API-05 : limitation de débit — rafale puis 429 avec Retry-After et en-têtes RateLimit ; l’anonyme est limité par adresse', async () => {
    await b.viderDebit();
    const l = await b.locataire();
    const ecrire = () => requete(b.serveur, 'POST', jetons(l), { jeton: l.jeton, corps: nouveauJeton('debit') });
    // Les jetons créés ici portent taches:lire, détenue par le jeton appelant.
    // En parallèle : le seau (20, 5 par seconde) n'a pas le temps de se remplir pendant la rafale.
    const r = await Promise.all(Array.from({ length: 30 }, ecrire));
    const permises = r.filter((x) => x.statut === 201);
    const refusees = r.filter((x) => x.statut === 429);
    // 503 CONFLICT_RETRY : conflit de sérialisation entre créations simultanées (quota), sans effet, à rejouer.
    const conflits = r.filter((x) => x.statut === 503);
    expect(conflits.every((x) => x.corps['code'] === 'CONFLICT_RETRY' && x.entetes['retry-after'] === '1')).toBe(true);
    expect(permises.length + refusees.length + conflits.length).toBe(30);
    expect(refusees.length).toBeGreaterThanOrEqual(9);
    expect(permises.length + conflits.length).toBeLessThanOrEqual(21);
    expect(refusees[0]?.corps['code']).toBe('RATE_LIMITED');
    expect(Number(refusees[0]?.entetes['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(r[0]?.entetes['ratelimit-policy']).toBe('"ecriture";q=20;w=4');
    expect(String(r[0]?.entetes['ratelimit'])).toMatch(/^"ecriture";r=\d+;t=\d+$/);
    const n = await b.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM jetons_api WHERE nom = 'debit'");
    expect(n.rows[0]?.n).toBe(permises.length);
    // La lecture a son propre seau : encore permise.
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: l.jeton })).statut).toBe(200);
    const anonymes = (
      await Promise.all(Array.from({ length: 30 }, () => requete(b.serveur, 'GET', '/api/v1/jobs')))
    ).map((x) => x.statut);
    expect(anonymes.filter((s) => s === 401).length).toBeGreaterThanOrEqual(20);
    expect(anonymes.filter((s) => s === 401).length).toBeLessThanOrEqual(21);
    expect(anonymes.filter((s) => s === 429).length).toBeGreaterThanOrEqual(9);
  });

  it('API-05 : seau partagé entre instances par Valkey ; Valkey injoignable — limite par instance, jamais levée', async () => {
    const p = { nom: 'essai', capacite: 3, parSeconde: 0.001 };
    const i1 = new LimiteurDebit(b.valkey, undefined, Date.now, b.espace);
    const i2 = new LimiteurDebit(b.valkey, undefined, Date.now, b.espace);
    const cle = randomUUID();
    const d = [
      await i1.consommer(cle, p),
      await i2.consommer(cle, p),
      await i1.consommer(cle, p),
      await i2.consommer(cle, p),
    ];
    expect(d.map((x) => x.permis)).toEqual([true, true, true, false]);
    expect(d.every((x) => !x.degrade)).toBe(true);
    const mort = new Redis(inject('valkeyUrl').replace(/:\d+$/, ':1'), {
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    const signalements: unknown[] = [];
    const degrade = new LimiteurDebit(mort, (e) => signalements.push(e));
    const e = [];
    for (let i = 0; i < 4; i++) e.push(await degrade.consommer(cle, p));
    expect(e.map((x) => x.permis)).toEqual([true, true, true, false]);
    expect(e.every((x) => x.degrade)).toBe(true);
    expect(signalements).toHaveLength(4);
    mort.disconnect();
  });

  it('API-05 : registre des versions — retrait au moins 12 mois après l’annonce, en-têtes Deprecation et Sunset, puis 410', async () => {
    expect(controlerRegistre(VERSIONS)).toEqual([]);
    const registre = [
      { nom: 'v1', publiee: '2026-01-01', obsolescenceAnnoncee: '2026-06-01', retrait: '2027-06-01' },
      { nom: 'v2', publiee: '2026-06-01' },
    ];
    expect(controlerRegistre(registre)).toEqual([]);
    expect(controlerRegistre([{ ...registre[0], retrait: '2027-05-31' }, registre[1]] as typeof registre)).toEqual([
      "v1 : retrait moins de 12 mois après l'annonce (API-05)",
    ]);
    expect(controlerRegistre([{ nom: 'v1', publiee: '2026-01-01', retrait: '2028-01-01' }])).toContain(
      "v1 : retrait sans annonce d'obsolescence",
    );
    expect(controlerRegistre([{ nom: 'v1', publiee: '2026-01-01', obsolescenceAnnoncee: '2026-02-01' }])).toContain(
      'v1 : la dernière version ne peut être annoncée obsolète sans remplaçante',
    );
    const e = entetesVersion('v1', new Date('2026-12-01T00:00:00Z'), registre);
    expect(e).toEqual({
      'Api-Version': 'v1',
      Deprecation: `@${String(Date.UTC(2026, 5, 1) / 1000)}`,
      Link: '</api/v2>; rel="successor-version"',
      Sunset: 'Tue, 01 Jun 2027 00:00:00 GMT',
    });
    expect(() => entetesVersion('v1', new Date('2027-06-01T00:00:00Z'), registre)).toThrow('retirée');
    const r = await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: a.jeton });
    expect(r.entetes['api-version']).toBe('v1');
    const inconnue = await requete(b.serveur, 'GET', '/api/v9/jobs', { jeton: a.jeton });
    expect(inconnue).toMatchObject({ statut: 404, corps: { code: 'API_VERSION_UNKNOWN' } });
  });

  it('API-05 et verrouillage : le profil prod refuse les conforts de développement', async () => {
    const { VerificateurOidc } = await import('../../apps/api/src/http/oidc.js');
    const oidc = new VerificateurOidc([
      {
        issuer: 'https://id.essai/realms/plateforme',
        realm: 'plateforme',
        audience: 'souverain-api',
        clients: ['panneau'],
        acr: ['2'],
      },
    ]);
    const base = { ...b.config, profil: 'prod' as const, oidc };
    expect(() => {
      controlerConfig({
        ...base,
        crochets: {
          ...base.crochets,
          politique: {
            ...politiqueSortie(['10.0.0.0/8'], { proxy: { hote: 'squid', port: 3128 } }),
            exceptionsPourEssai: ['127.0.0.1'],
          },
        },
      });
    }).toThrow('exceptions de sortie réservées aux essais');
    expect(() => {
      controlerConfig(base);
    }).toThrow('proxy de sortie requis');
    // E-31 (S2-1, S3-2) : en production, https, clients admis et niveau d'authentification obligatoires.
    const prodProxy = {
      ...base.crochets,
      politique: politiqueSortie(['10.0.0.0/8'], { proxy: { hote: 'squid', port: 3128 } }),
    };
    const cas: [ConstructorParameters<typeof VerificateurOidc>[0][number], string][] = [
      [
        { issuer: 'http://id.essai/realms/plateforme', realm: 'plateforme', audience: 'a', clients: ['p'], acr: ['2'] },
        'https requis',
      ],
      [
        {
          issuer: 'https://id.essai/realms/plateforme',
          jwks: 'http://kc.svc/certs',
          realm: 'plateforme',
          audience: 'a',
          clients: ['p'],
          acr: ['2'],
        },
        'https requis',
      ],
      [
        { issuer: 'https://id.essai/realms/plateforme', realm: 'plateforme', audience: 'a', acr: ['2'] },
        'clients admis',
      ],
      [
        { issuer: 'https://id.essai/realms/plateforme', realm: 'plateforme', audience: 'a', clients: ['p'] },
        'niveau d’authentification',
      ],
    ];
    for (const [e, motif] of cas)
      expect(() => {
        controlerConfig({ ...base, oidc: new VerificateurOidc([e]), crochets: prodProxy });
      }, motif).toThrow(motif);
    const { oidc: _o, ...sansOidc } = base;
    expect(_o).toBeDefined();
    expect(() => {
      controlerConfig({
        ...sansOidc,
        crochets: {
          ...base.crochets,
          politique: politiqueSortie(['10.0.0.0/8'], { proxy: { hote: 'squid', port: 3128 } }),
        },
      });
    }).toThrow('vérification des jetons Keycloak requise');
    const { valkey, ...sansValkey } = base;
    expect(valkey).toBeDefined();
    expect(() => {
      controlerConfig({
        ...sansValkey,
        crochets: {
          ...base.crochets,
          politique: politiqueSortie(['10.0.0.0/8'], { proxy: { hote: 'squid', port: 3128 } }),
        },
      });
    }).toThrow('Valkey requis');
    expect(() => {
      controlerConfig({
        ...base,
        crochets: {
          ...base.crochets,
          politique: politiqueSortie(['10.0.0.0/8'], { proxy: { hote: 'squid', port: 3128 } }),
        },
      });
    }).not.toThrow();
    // E-14 (S3-5) : sans plages internes du MOA déclarées, la garde de sortie ne protège pas ses machines.
    expect(() => {
      controlerConfig({
        ...base,
        crochets: { ...base.crochets, politique: politiqueSortie([], { proxy: { hote: 'squid', port: 3128 } }) },
      });
    }).toThrow('plages internes du MOA requises');
    // Deux secrets distincts : la clé des curseurs n'est pas la clé maîtresse des crochets.
    expect(() => {
      controlerConfig({
        ...base,
        curseurs: { courante: { id: 'k1', cle: base.crochets.cleMaitresse } },
        crochets: {
          ...base.crochets,
          politique: politiqueSortie(['10.0.0.0/8'], { proxy: { hote: 'squid', port: 3128 } }),
        },
      });
    }).toThrow('doit différer de la clé maîtresse');
    expect(() => {
      controlerConfig({ ...b.config, curseurs: { courante: { id: 'k', cle: Buffer.alloc(8) } } });
    }).toThrow('trop courte');
  });
});
