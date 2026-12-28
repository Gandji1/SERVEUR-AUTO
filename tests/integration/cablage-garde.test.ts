/**
 * T3-12 / T3-09 — câblage dans le serveur de ce que les lots précédents avaient livré sans le brancher :
 *  - CLU-22 : `garderRequete` avant toute route (503 RECONSTRUCTION_READ_ONLY / RECONSTRUCTION_IN_PROGRESS) ;
 *  - AUT-15, AUT-17 : `GardeHorloge` et `exigerHorlogeFiable` dans les sessions du panneau et la vérification des jetons OIDC
 *    (503 HORLOGE_INCERTAINE, échec fermé) ; tour de la garde et plancher persisté par `demarrer`.
 * Bout en bout : requête HTTP → refus ou acceptation. PostgreSQL réel ; horloges (murale, monotone) injectées, aucune source de temps
 * réelle (chrony, GNSS : non vérifié). Le Keycloak n'est pas nécessaire : la session est ouverte par le code de production.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { GardeHorloge } from '../../apps/api/src/domaine/horloge-fiable.js';
import { lireEtatQuorum } from '../../apps/api/src/domaine/reconstruction-quorum.js';
import { ouvrirSession, TEMOIN_SESSION } from '../../apps/api/src/domaine/sessions.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { demarrer } from '../../apps/api/src/principal.js';
import { horlogeDeLEnvironnement, quorumGardeActive } from '../../apps/api/src/infra/garde-env.js';
import { banc, requete, type Banc } from './api-base.js';
import { baseDeTest } from './base.js';

const ORIGINE = 'https://admin.essai.invalid';
const ISSUER = 'https://id.essai.invalid/realms/plateforme';
const oidc = (): VerificateurOidc =>
  new VerificateurOidc([
    { issuer: ISSUER, realm: 'plateforme', audience: 'souverain-api', clients: ['souverain-panneau'], acr: ['1'] },
  ]);
const connexion = { issuer: ISSUER, client: 'souverain-panneau', redirection: `${ORIGINE}/r`, origine: ORIGINE };
const jetonBidon = 'aaaa.bbbb.cccc';

async function fixerEtat(b: Banc, etat: string): Promise<void> {
  await b.proprietaire.query('UPDATE reconstruction_quorum SET etat = $1, generation = $2', [
    etat,
    etat === 'ECRITURE' ? 0 : 1,
  ]);
}

describe('CLU-22 — garde de reconstruction câblée avant toute route', () => {
  let garde: Banc;
  let libre: Banc;
  beforeAll(async () => {
    garde = await banc({ config: { etatQuorum: () => lireEtatQuorum(garde.pool) } });
    libre = await banc();
  }, 120_000);
  afterAll(async () => {
    await Promise.all([garde.fermer(), libre.fermer()]);
  }, 60_000);

  const poster = (b: Banc, jeton: string, id: string) =>
    requete(b.serveur, 'POST', `/api/v1/organizations/${id}/api-tokens`, { jeton, corps: {} });

  it('CLU-22 : état ECRITURE, la requête atteint la route (400 validation, pas 503)', async () => {
    const l = await garde.locataire();
    expect((await poster(garde, l.jeton, l.organisationId)).statut).toBe(400);
    expect(
      (await requete(garde.serveur, 'GET', `/api/v1/organizations/${l.organisationId}`, { jeton: l.jeton })).statut,
    ).toBe(200);
  });

  it('CLU-22 : LECTURE_SEULE, une écriture est refusée 503 RECONSTRUCTION_READ_ONLY avant la route, une lecture passe', async () => {
    const l = await garde.locataire();
    await fixerEtat(garde, 'LECTURE_SEULE');
    try {
      const w = await poster(garde, l.jeton, l.organisationId);
      expect(w).toMatchObject({ statut: 503, corps: { code: 'RECONSTRUCTION_READ_ONLY' } });
      // même sans jeton : la garde précède l'authentification (aucune route n'est servie)
      const sans = await requete(garde.serveur, 'POST', `/api/v1/organizations/${l.organisationId}/api-tokens`, {
        corps: {},
      });
      expect(sans).toMatchObject({ statut: 503, corps: { code: 'RECONSTRUCTION_READ_ONLY' } });
      const r = await requete(garde.serveur, 'GET', `/api/v1/organizations/${l.organisationId}`, { jeton: l.jeton });
      expect(r.statut).toBe(200);
    } finally {
      await fixerEtat(garde, 'ECRITURE');
    }
    expect((await poster(garde, l.jeton, l.organisationId)).statut).toBe(400);
  });

  it('CLU-22 : RECONSTRUCTION, même une lecture est refusée 503 RECONSTRUCTION_IN_PROGRESS, le flux temps réel aussi', async () => {
    const l = await garde.locataire(['evenements:lire']);
    await fixerEtat(garde, 'RECONSTRUCTION');
    try {
      const r = await requete(garde.serveur, 'GET', `/api/v1/organizations/${l.organisationId}`, { jeton: l.jeton });
      expect(r).toMatchObject({ statut: 503, corps: { code: 'RECONSTRUCTION_IN_PROGRESS' } });
      await garde.serveur.app.listen(0, '127.0.0.1');
      const adresse = (await garde.serveur.app.getUrl()).replace('http', 'ws');
      const statut = await new Promise<number>((ok, ko) => {
        const ws = new WebSocket(`${adresse}/api/v1/events`, { headers: { authorization: `Bearer ${l.jeton}` } });
        ws.once('open', () => {
          ws.close();
          ko(new Error('flux ouvert pendant la reconstruction'));
        });
        ws.once('unexpected-response', (_q, rep) => {
          ok(rep.statusCode ?? 0);
        });
        ws.once('error', ko);
      });
      expect(statut).toBe(503);
    } finally {
      await fixerEtat(garde, 'ECRITURE');
    }
  });

  it('CLU-22 : sans la garde configurée (variable absente), le comportement est inchangé même en LECTURE_SEULE', async () => {
    const l = await libre.locataire();
    await fixerEtat(libre, 'LECTURE_SEULE');
    expect((await poster(libre, l.jeton, l.organisationId)).statut).toBe(400);
    await fixerEtat(libre, 'ECRITURE');
  });
});

describe('AUT-15, AUT-17 — garde d’horloge câblée dans les sessions du panneau et les jetons OIDC', () => {
  let b: Banc;
  let libre: Banc;
  let mur = Date.now();
  let mono = 7_000_000;
  const passe = (ms: number): void => {
    mur += ms;
    mono += ms;
  };
  let garde: GardeHorloge;
  let temoin = '';
  let temoinLibre = '';
  let sessionId = '';

  async function compte(banc0: Banc): Promise<{ id: string; sujet: string }> {
    const sujet = `essai-${randomBytes(5).toString('hex')}`;
    const id = await transaction(banc0.pool, async (c) => {
      const r = await c.query<{ id: string }>(
        "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
        [sujet],
      );
      const nouveau = r.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: nouveau,
        version: 1,
        type: 'utilisateur.cree',
        donnees: {},
        correlation: 'essai',
      });
      await c.query("INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, 'super_administrateur')", [nouveau]);
      return nouveau;
    });
    return { id, sujet };
  }

  beforeAll(async () => {
    garde = new GardeHorloge({ murale: () => new Date(mur), monotone: () => mono });
    b = await banc({ config: { oidc: oidc(), connexion, gardeHorloge: garde } });
    libre = await banc({ config: { oidc: oidc(), connexion } });
    const c1 = await compte(b);
    temoin = await ouvrirSession(b.pool, c1.id, c1.sujet, '127.0.0.1', 'essai', new Date());
    sessionId =
      (await b.pool.query<{ id: string }>('SELECT id FROM sessions ORDER BY cree_le DESC LIMIT 1')).rows[0]?.id ?? '';
    const c2 = await compte(libre);
    temoinLibre = await ouvrirSession(libre.pool, c2.id, c2.sujet, '127.0.0.1', 'essai', new Date());
  }, 120_000);
  afterAll(async () => {
    await Promise.all([b.fermer(), libre.fermer()]);
  }, 60_000);

  const lister = (banc0: Banc, t: string) =>
    requete(banc0.serveur, 'GET', '/api/v1/sessions', { entetes: { cookie: `${TEMOIN_SESSION}=${t}` } });
  const bearer = (banc0: Banc) => requete(banc0.serveur, 'GET', '/api/v1/sessions', { jeton: jetonBidon });
  const retour = (banc0: Banc) =>
    requete(banc0.serveur, 'GET', '/api/v1/connexion/retour?code=x&state=y', {
      entetes: { cookie: '__Host-souverain-connexion=z' },
    });

  it('AUT-15 : horloge fiable, la session du panneau est servie (200) et un jeton illisible est refusé 401 (pas 503)', async () => {
    await b.viderDebit();
    expect((await lister(b, temoin)).statut).toBe(200);
    expect(garde.evaluer().fiable).toBe(true);
    expect(await bearer(b)).toMatchObject({ statut: 401 });
  });

  it('AUT-15 : un saut de l’horloge murale rend l’horloge incertaine : session, jeton OIDC et connexion refusés 503 HORLOGE_INCERTAINE, session non révoquée', async () => {
    await b.viderDebit();
    mur += 10_000; // saut avant de 10 s sans que l'horloge monotone avance : > 1 s, horloge INCERTAINE
    expect(garde.evaluer().fiable).toBe(false);
    for (const r of [await lister(b, temoin), await bearer(b), await retour(b)])
      expect(r).toMatchObject({ statut: 503, corps: { code: 'HORLOGE_INCERTAINE' } });
    const s = await b.pool.query<{ revoque_le: Date | null }>('SELECT revoque_le FROM sessions WHERE id = $1', [
      sessionId,
    ]);
    expect(s.rows[0]?.revoque_le).toBeNull();
  });

  it('AUT-15 : sans la garde configurée (variable absente), les mêmes requêtes sont traitées comme avant (200 / 401)', async () => {
    await libre.viderDebit();
    expect((await lister(libre, temoinLibre)).statut).toBe(200);
    expect(await bearer(libre)).toMatchObject({ statut: 401 });
    expect((await retour(libre)).corps['code']).not.toBe('HORLOGE_INCERTAINE');
  });

  it('AUT-17 : plus de 72 h sans source de temps, l’horloge devient incertaine et la session est refusée (échec fermé)', async () => {
    const g = new GardeHorloge({ murale: () => new Date(mur), monotone: () => mono });
    const b3 = await banc({ config: { oidc: oidc(), connexion, gardeHorloge: g } });
    try {
      const c = await compte(b3);
      const t = await ouvrirSession(b3.pool, c.id, c.sujet, '127.0.0.1', 'essai', new Date());
      g.observerSource(0);
      expect((await lister(b3, t)).statut).toBe(200);
      g.observerSource(null);
      passe(73 * 3_600_000);
      expect(g.evaluer().etat).toBe('INCERTAINE');
      await b3.viderDebit();
      expect(await lister(b3, t)).toMatchObject({ statut: 503, corps: { code: 'HORLOGE_INCERTAINE' } });
    } finally {
      await b3.fermer();
    }
  }, 60_000);
});

describe('T3-12, T3-09 — configuration par l’environnement', () => {
  it('AUT-15 : horlogeDeLEnvironnement — absent : rien ; nom ou chemin invalide : refus ; source lue, périmée ou illisible : écart ou null', async () => {
    expect(horlogeDeLEnvironnement({})).toBeUndefined();
    expect(() => horlogeDeLEnvironnement({ SOUVERAIN_HORLOGE_NOEUD: 'Noeud 1' })).toThrow('SOUVERAIN_HORLOGE_NOEUD');
    expect(() => horlogeDeLEnvironnement({ SOUVERAIN_HORLOGE_NOEUD: 'n1', SOUVERAIN_HORLOGE_SOURCE: 'rel' })).toThrow(
      'SOUVERAIN_HORLOGE_SOURCE',
    );
    expect(() =>
      horlogeDeLEnvironnement({ SOUVERAIN_HORLOGE_NOEUD: 'n1', SOUVERAIN_HORLOGE_INTERVALLE_S: '1' }),
    ).toThrow('SOUVERAIN_HORLOGE_INTERVALLE_S');
    const d = mkdtempSync(join(tmpdir(), 'h24-horloge-'));
    try {
      const f = join(d, 'ecart');
      const c = horlogeDeLEnvironnement({ SOUVERAIN_HORLOGE_NOEUD: 'n1', SOUVERAIN_HORLOGE_SOURCE: f });
      expect(c?.intervalleMs).toBe(60_000);
      expect(await c?.lireSource()).toBeNull(); // fichier absent : source coupée
      writeFileSync(f, '12.5\n');
      expect(await c?.lireSource()).toBe(12.5);
      writeFileSync(f, 'pas un nombre');
      expect(await c?.lireSource()).toBeNull();
      writeFileSync(f, '3');
      const vieux = new Date(Date.now() - 6 * 60_000);
      utimesSync(f, vieux, vieux);
      expect(await c?.lireSource()).toBeNull(); // plus ancien que le silence toléré (5 min)
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('CLU-22 : quorumGardeActive — absent ou non : inactive ; oui : active ; autre : refus', () => {
    expect(quorumGardeActive({})).toBe(false);
    expect(quorumGardeActive({ SOUVERAIN_QUORUM_GARDE: 'non' })).toBe(false);
    expect(quorumGardeActive({ SOUVERAIN_QUORUM_GARDE: 'oui' })).toBe(true);
    expect(() => quorumGardeActive({ SOUVERAIN_QUORUM_GARDE: 'peut-être' })).toThrow('SOUVERAIN_QUORUM_GARDE');
  });
});

describe('T3-12, T3-09 — `demarrer` installe les gardes quand l’environnement le demande', () => {
  let base: Awaited<ReturnType<typeof baseDeTest>>;
  beforeAll(async () => {
    base = await baseDeTest();
  }, 120_000);
  afterAll(async () => base.fermer(), 60_000);
  const env = (): Record<string, string> => ({
    SOUVERAIN_PROFIL: 'dev',
    SOUVERAIN_PG_MIGRATION: base.url,
    SOUVERAIN_PG_APP: base.urlApp,
    SOUVERAIN_ECOUTE: '127.0.0.1:0',
  });

  it('CLU-22 : SOUVERAIN_QUORUM_GARDE=oui, une écriture est refusée 503 en LECTURE_SEULE ; sans la variable, la requête arrive à l’authentification (401)', async () => {
    const sans = await demarrer(env(), { surveillanceMs: 60_000, alertesMs: 60_000 });
    const avec = await demarrer(
      { ...env(), SOUVERAIN_QUORUM_GARDE: 'oui' },
      { surveillanceMs: 60_000, alertesMs: 60_000 },
    );
    try {
      await base.proprietaire.query("UPDATE reconstruction_quorum SET etat = 'LECTURE_SEULE', generation = 1");
      const corps = JSON.stringify({});
      const cible = (a: string): string => `${a}/api/v1/organizations/00000000-0000-7000-8000-000000000000/api-tokens`;
      const entetes = { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() };
      const r1 = await fetch(cible(avec.adresse), { method: 'POST', headers: entetes, body: corps });
      expect(r1.status).toBe(503);
      expect(((await r1.json()) as { code: string }).code).toBe('RECONSTRUCTION_READ_ONLY');
      const r2 = await fetch(cible(sans.adresse), { method: 'POST', headers: entetes, body: corps });
      expect(r2.status).toBe(401);
    } finally {
      await base.proprietaire.query("UPDATE reconstruction_quorum SET etat = 'ECRITURE', generation = 0");
      await sans.fermer();
      await avec.fermer();
    }
  }, 60_000);

  it('AUT-15 : SOUVERAIN_HORLOGE_NOEUD, un plancher persisté dans le futur (horloge revenue en arrière) rend l’horloge incertaine : un jeton OIDC est refusé 503 HORLOGE_INCERTAINE ; sans la variable, 401', async () => {
    const noeud = `h24-${randomBytes(3).toString('hex')}`;
    await base.proprietaire.query(
      "INSERT INTO horloge_reperes (noeud, plancher) VALUES ($1, now() + interval '2 hours')",
      [noeud],
    );
    const oidcEnv = { ...env(), SOUVERAIN_OIDC_EMETTEUR: ISSUER };
    const avec = await demarrer(
      { ...oidcEnv, SOUVERAIN_HORLOGE_NOEUD: noeud },
      { surveillanceMs: 60_000, alertesMs: 60_000 },
    );
    const sans = await demarrer(oidcEnv, { surveillanceMs: 60_000, alertesMs: 60_000 });
    try {
      const appel = (a: string): Promise<Response> =>
        fetch(`${a}/api/v1/sessions`, { headers: { authorization: `Bearer ${jetonBidon}` } });
      const r1 = await appel(avec.adresse);
      expect(r1.status).toBe(503);
      expect(((await r1.json()) as { code: string }).code).toBe('HORLOGE_INCERTAINE');
      expect((await appel(sans.adresse)).status).toBe(401);
    } finally {
      await avec.fermer();
      await sans.fermer();
    }
  }, 60_000);

  it('AUT-15 : SOUVERAIN_HORLOGE_NOEUD, le tour de la garde persiste le plancher et journalise la source perdue (systeme:horloge) ; l’arrêt est propre', async () => {
    const noeud = `h24-${randomBytes(3).toString('hex')}`;
    const s = await demarrer(
      { ...env(), SOUVERAIN_HORLOGE_NOEUD: noeud, SOUVERAIN_HORLOGE_INTERVALLE_S: '5' },
      { surveillanceMs: 60_000, alertesMs: 60_000 },
    );
    try {
      let plancher = 0;
      let audit = 0;
      for (let i = 0; i < 40 && (plancher === 0 || audit === 0); i++) {
        await new Promise((r) => setTimeout(r, 500));
        plancher =
          (await base.proprietaire.query('SELECT 1 FROM horloge_reperes WHERE noeud = $1', [noeud])).rowCount ?? 0;
        audit =
          (
            await base.proprietaire.query(
              "SELECT 1 FROM journal_audit WHERE auteur = 'systeme:horloge' AND action = 'automatique.source_perdue' AND ressource = $1",
              [`noeud/${noeud}`],
            )
          ).rowCount ?? 0;
      }
      expect(plancher).toBe(1);
      expect(audit).toBeGreaterThanOrEqual(1);
    } finally {
      await s.fermer();
    }
  }, 60_000);
});
