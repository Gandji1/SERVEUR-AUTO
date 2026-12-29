/**
 * T4-07 — navigation hors connexion par site, côté serveur, sur PostgreSQL et serveur NestJS RÉELS.
 * APP-17 (bloc `offline` du manifeste), CLI-22 (quota), CLI-23 (seul le déclaré), CLI-24 (une écriture n'est jamais perdue
 * en silence : appliquée, conflit ou refus enregistrés), CLI-30 (niveaux L, A, N) ; E-16, E-23 §3 (idempotence par action).
 * Le navigateur (service worker, file, état affiché) est éprouvé par tests/e2e/hors-connexion-navigateur.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { banc, requete, type Banc, type Locataire } from './api-base.js';
import { creerSite } from './hors-connexion-banc.js';

let b: Banc;
let l: Locataire;
const H = '/api/v1/hors-connexion';
const SDK = 'souverain-sync/v1';

beforeAll(async () => {
  b = await banc();
  l = await b.locataire();
}, 120_000);
afterAll(async () => {
  await b.fermer();
});

async function brut(url: string): Promise<{ statut: number; corps: string; entetes: Record<string, unknown> }> {
  await b.viderDebit();
  const r = await b.serveur.app.getHttpAdapter().getInstance().inject({ method: 'GET', url });
  return { statut: r.statusCode, corps: r.body, entetes: r.headers };
}
const depuis =
  (jeton: string) =>
  async (nom: string, corps: unknown, cle = randomUUID()) => {
    await b.viderDebit();
    return requete(b.serveur, 'POST', `${H}/sites/${nom}/actions`, { jeton, corps, cle });
  };
const ecrire = (cible: string, charge: unknown, base: number | null, creeLe = new Date().toISOString()) => ({
  type: 'document.ecrire',
  cible,
  base,
  charge,
  creeLe,
});

describe('APP-17 CLI-22 CLI-30 : la politique vient du manifeste', () => {
  it('APP-17 : sans bloc offline, le niveau est « aucun » et le site n’a pas de service worker (CLI-23)', async () => {
    const s = await creerSite(b, l, undefined);
    const p = await brut(`${H}/sites/${s.nom}/politique`);
    expect(JSON.parse(p.corps)).toMatchObject({ niveau: 'aucun', routes: [], ecritures: false });
    const sw = await brut(`${H}/sites/${s.nom}/sw.js`);
    expect(sw.statut).toBe(404);
  });

  it('CLI-22 : le quota par défaut est de 100 Mo ; celui du manifeste est repris', async () => {
    const defaut = await creerSite(b, l, { level: 'L', routes: ['/'] });
    expect(JSON.parse((await brut(`${H}/sites/${defaut.nom}/politique`)).corps)).toMatchObject({
      quotaOctets: 100 * 1024 * 1024,
    });
    const sept = await creerSite(b, l, { level: 'L', routes: ['/'], quotaMb: 7 });
    expect(JSON.parse((await brut(`${H}/sites/${sept.nom}/politique`)).corps)).toMatchObject({
      quotaOctets: 7 * 1024 * 1024,
    });
  });

  it('CLI-30 : L = lecture seule ; A sans SDK = lecture seule ; A avec SDK et N = écritures différées', async () => {
    const niveaux: [Record<string, unknown>, boolean, boolean][] = [
      [{ level: 'L', routes: ['/'] }, false, false],
      [{ level: 'A', routes: ['/'] }, false, false],
      [{ level: 'A', routes: ['/'], syncSdk: SDK }, true, false],
      [{ level: 'N', routes: ['/'], syncSdk: SDK }, true, true],
    ];
    for (const [offline, ecritures, reseauLocal] of niveaux) {
      const s = await creerSite(b, l, offline);
      const p = JSON.parse((await brut(`${H}/sites/${s.nom}/politique`)).corps) as Record<string, unknown>;
      expect(p, JSON.stringify(offline)).toMatchObject({ niveau: offline['level'], ecritures, reseauLocal });
    }
  });

  it('CLI-23 : le service worker ne contient que les routes déclarées ; un site suspendu ou inconnu n’a rien', async () => {
    const s = await creerSite(b, l, { level: 'L', routes: ['/catalogue', '/produit/*'] });
    const sw = await brut(`${H}/sites/${s.nom}/sw.js`);
    expect(sw.statut).toBe(200);
    expect(sw.entetes['content-type']).toContain('javascript');
    expect(sw.entetes['service-worker-allowed']).toBe('/');
    expect(sw.corps).toContain('"routes":["/catalogue","/produit/*"]');
    expect(sw.corps).not.toContain('/admin');
    expect((await brut(`${H}/sites/inconnu.exemple/sw.js`)).statut).toBe(404);
    const autre = await b.locataire();
    const susp = await creerSite(b, autre, { level: 'L', routes: ['/'] });
    await b.proprietaire.query("INSERT INTO suspensions_locataire (organisation_id, demandeur) VALUES ($1, 'essai')", [
      autre.organisationId,
    ]);
    expect((await brut(`${H}/sites/${susp.nom}/politique`)).statut).toBe(404);
    expect((await brut(`${H}/sites/${susp.nom}/sw.js`)).statut).toBe(404);
  });

  it('CLI-23 : une route absurde du manifeste (traversée, point encodé) n’entre jamais dans la politique servie', async () => {
    const s = await creerSite(b, l, { level: 'L', routes: ['/ok', '/a/%2e%2e/b', 'sans-barre', '/x/*/y'] });
    const p = JSON.parse((await brut(`${H}/sites/${s.nom}/politique`)).corps) as { routes: string[] };
    expect(p.routes).toEqual(['/ok']);
  });
});

describe('CLI-24 CLI-30 E-23 : écritures différées, idempotence et conflits tranchés à la source', () => {
  it('CLI-24 : application, rejeu de la même clé sans second effet, y compris pour une action vieille de 40 jours', async () => {
    const s = await creerSite(b, l, { level: 'A', routes: ['/'], syncSdk: SDK });
    const post = depuis(l.jeton);
    const cle = randomUUID();
    const vieille = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const a = ecrire('doc/1', { v: 'a' }, null, vieille);
    const r1 = await post(s.nom, a, cle);
    expect(r1.statut).toBe(200);
    expect(r1.corps).toMatchObject({ statut: 'appliquee', version: 1, cle });
    const r2 = await post(s.nom, a, cle);
    expect(r2.corps).toMatchObject({ statut: 'deja_appliquee', version: 1 });
    const doc = await requete(b.serveur, 'GET', `${H}/sites/${s.nom}/document?cle=doc/1`, { jeton: l.jeton });
    expect(doc.corps).toMatchObject({ version: 1, valeur: { v: 'a' } });
    const n = await b.pool.query('SELECT count(*)::int AS n FROM actions_hors_connexion WHERE application_id = $1', [
      s.applicationId,
    ]);
    expect(n.rows[0]).toEqual({ n: 1 });
  });

  it('E-23 §3 : même clé, autre corps : 422, rien n’est écrit', async () => {
    const s = await creerSite(b, l, { level: 'A', routes: ['/'], syncSdk: SDK });
    const post = depuis(l.jeton);
    const cle = randomUUID();
    await post(s.nom, ecrire('d', { v: 1 }, null), cle);
    const r = await post(s.nom, ecrire('d', { v: 2 }, 1), cle);
    expect(r.statut).toBe(422);
    expect(r.corps['code']).toBe('IDEMPOTENCY_KEY_REUSED');
    const doc = await requete(b.serveur, 'GET', `${H}/sites/${s.nom}/document?cle=d`, { jeton: l.jeton });
    expect(doc.corps).toMatchObject({ version: 1, valeur: { v: 1 } });
  });

  it('CLI-24 : 4 vagues de 8 envois simultanés de la même action = un seul effet', async () => {
    const s = await creerSite(b, l, { level: 'A', routes: ['/'], syncSdk: SDK });
    const cle = randomUUID();
    const a = ecrire('cpt', { n: 1 }, null);
    const post = depuis(l.jeton);
    const rs = [];
    for (let vague = 0; vague < 4; vague++)
      rs.push(...(await Promise.all(Array.from({ length: 8 }, () => post(s.nom, a, cle)))));
    expect(rs.map((r) => r.statut)).toEqual(Array<number>(32).fill(200));
    const statuts = rs.map((r) => r.corps['statut']);
    expect(statuts.filter((x) => x === 'appliquee')).toHaveLength(1);
    expect(statuts.filter((x) => x === 'deja_appliquee')).toHaveLength(31);
    const v = await b.pool.query('SELECT version FROM documents_hors_connexion WHERE application_id = $1', [
      s.applicationId,
    ]);
    expect(v.rows).toEqual([{ version: 1 }]);
  });

  it('CLI-32 CLI-24 : un conflit est tranché à la source (valeur intacte), rendu avec la valeur courante, et rejoué à l’identique', async () => {
    const s = await creerSite(b, l, { level: 'A', routes: ['/'], syncSdk: SDK });
    const post = depuis(l.jeton);
    await post(s.nom, ecrire('fiche', { t: 'serveur' }, null));
    const perime = randomUUID();
    const hors = ecrire('fiche', { t: 'client hors ligne' }, null);
    const r = await post(s.nom, hors, perime);
    expect(r.corps).toMatchObject({ statut: 'conflit', version: 1, courant: { t: 'serveur' } });
    const rejeu = await post(s.nom, hors, perime);
    expect(rejeu.corps).toMatchObject({ statut: 'conflit', courant: { t: 'serveur' } });
    const doc = await requete(b.serveur, 'GET', `${H}/sites/${s.nom}/document?cle=fiche`, { jeton: l.jeton });
    expect(doc.corps).toMatchObject({ version: 1, valeur: { t: 'serveur' } });
    // L'utilisateur tranche : nouvelle action (nouvelle clé) fondée sur la version courante.
    const reprise = await post(s.nom, ecrire('fiche', { t: 'client hors ligne' }, 1));
    expect(reprise.corps).toMatchObject({ statut: 'appliquee', version: 2 });
  });

  it('CLI-30 : en niveau L, une écriture est refusée ET enregistrée (jamais perdue) ; l’action trop ancienne aussi', async () => {
    const lecture = await creerSite(b, l, { level: 'L', routes: ['/'] });
    const post = depuis(l.jeton);
    const r = await post(lecture.nom, ecrire('x', 1, null));
    expect(r.corps).toMatchObject({ statut: 'refusee', detail: 'ecritures_non_declarees' });
    const s = await creerSite(b, l, { level: 'A', routes: ['/'], syncSdk: SDK });
    const vieille = new Date(Date.now() - 91 * 86_400_000).toISOString();
    expect((await post(s.nom, ecrire('x', 1, null, vieille))).corps).toMatchObject({
      statut: 'refusee',
      detail: 'action_trop_ancienne',
    });
    const n = await b.pool.query(
      "SELECT count(*)::int AS n FROM actions_hors_connexion WHERE application_id = ANY($1) AND statut = 'refusee'",
      [[lecture.applicationId, s.applicationId]],
    );
    expect(n.rows[0]).toEqual({ n: 2 });
  });

  it('CLI-24 : suppression par pierre tombale ; la version ne se réutilise jamais', async () => {
    const s = await creerSite(b, l, { level: 'A', routes: ['/'], syncSdk: SDK });
    const post = depuis(l.jeton);
    await post(s.nom, ecrire('d', 1, null));
    const sup = { type: 'document.supprimer', cible: 'd', base: 1, creeLe: new Date().toISOString() };
    expect((await post(s.nom, sup)).corps).toMatchObject({ statut: 'appliquee', version: 2 });
    expect((await post(s.nom, { ...sup, base: 2 })).corps).toMatchObject({
      statut: 'refusee',
      detail: 'cible_absente',
    });
    expect((await post(s.nom, ecrire('d', 3, null))).corps).toMatchObject({ statut: 'appliquee', version: 3 });
  });

  it('CLI-23 : droits non contournés : sans jeton 401, jeton en lecture seule 403, autre organisation 404', async () => {
    const s = await creerSite(b, l, { level: 'A', routes: ['/'], syncSdk: SDK });
    await b.viderDebit();
    expect(
      (await requete(b.serveur, 'POST', `${H}/sites/${s.nom}/actions`, { corps: ecrire('d', 1, null) })).statut,
    ).toBe(401);
    const lecteur = await b.jetonDe(l, ['applications:lire']);
    expect((await depuis(lecteur)(s.nom, ecrire('d', 1, null))).statut).toBe(403);
    const autre = await b.locataire();
    expect((await depuis(autre.jeton)(s.nom, ecrire('d', 1, null))).statut).toBe(404);
    const nul = await b.pool.query('SELECT count(*)::int AS n FROM actions_hors_connexion WHERE application_id = $1', [
      s.applicationId,
    ]);
    expect(nul.rows[0]).toEqual({ n: 0 });
  });

  it('CLI-24 : corps invalide = 400 ; le registre est en ajout seul (INV-04) ; le texte secret est refusé par la base (ADM-12)', async () => {
    const s = await creerSite(b, l, { level: 'A', routes: ['/'], syncSdk: SDK });
    const post = depuis(l.jeton);
    expect((await post(s.nom, { ...ecrire('d', 1, null), extra: true })).statut).toBe(400);
    expect((await post(s.nom, ecrire('../etc/passwd', 1, null))).statut).toBe(400);
    await post(s.nom, ecrire('d', 1, null));
    await expect(b.proprietaire.query("UPDATE actions_hors_connexion SET statut = 'refusee'")).rejects.toThrow(
      'ajout seul',
    );
    await expect(b.proprietaire.query('DELETE FROM actions_hors_connexion')).rejects.toThrow('ajout seul');
    await expect(
      b.proprietaire.query("UPDATE documents_hors_connexion SET version = 1, valeur = '2' WHERE application_id = $1", [
        s.applicationId,
      ]),
    ).rejects.toThrow('ne peut que croître');
    await expect(
      b.proprietaire.query(
        "INSERT INTO documents_hors_connexion (application_id, cle, version, valeur) VALUES ($1, 'k', 1, $2)",
        [
          s.applicationId,
          JSON.stringify({
            cle: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----',
          }),
        ],
      ),
    ).rejects.toThrow('documents_hors_connexion_sans_secret');
  });
});
