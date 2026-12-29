/**
 * APP-03, APP-05, APP-06, API-04, ADM-12 — routes /depots-sources sur le serveur NestJS réel (PostgreSQL et Valkey réels, stockage
 * en mémoire) : parcours multipartie complet et reprise, droits (`applications:ecrire` / `applications:lire`), cloisonnement par
 * organisation, idempotence, quota de disque, refus 501 « non configuré », paire (code, base).
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnalyseurFlux } from '../../apps/api/src/domaine/analyse-flux.js';
import { REGLAGES_DEPOT_DEFAUT } from '../../apps/api/src/domaine/limites-depot.js';
import { ouvrirPaire, activerPaire } from '../../apps/api/src/domaine/paire-code-base.js';
import type { ConfigDepotsSources } from '../../apps/api/src/http/depots-sources.js';
import { banc, requete, type Banc, type Locataire } from '../integration/api-base.js';
import { creerApplication } from '../integration/application-essai.js';
import { tar, tgz } from './outils-paquet.js';
import { StockageMemoire } from './outils-stockage.js';

const PART = 5 * 1024 * 1024;
let b: Banc;
let st: StockageMemoire;
let reglages = { ...REGLAGES_DEPOT_DEFAUT, partOctets: PART };
const saine: AnalyseurFlux = {
  ouvrir: () => ({
    ecrire: () => Promise.resolve(),
    terminer: () => Promise.resolve({ etat: 'sain' as const }),
    annuler: () => undefined,
  }),
};
const configDepots = (): ConfigDepotsSources => ({ depots: { stockage: st, reglages, analyseur: saine } });
const posee = (c: ConfigDepotsSources | undefined): void => {
  (b.config as { depotsSources?: ConfigDepotsSources | undefined }).depotsSources = c;
};
beforeAll(async () => {
  st = new StockageMemoire();
  b = await banc();
  posee(configDepots());
}, 120_000);
afterAll(async () => b.fermer());

const sha = (x: Buffer): string => createHash('sha256').update(x).digest('hex');
const paquet = (): Buffer =>
  tgz(
    tar([
      { nom: 'Dockerfile', donnees: Buffer.from(`FROM scratch\n# ${randomBytes(4).toString('hex')}\n`) },
      { nom: 'data.bin', donnees: randomBytes(7 * 1024 * 1024) },
    ]),
  );
const demander = (l: Locataire, x: Buffer, o: Record<string, unknown> = {}, cle?: string | null) =>
  requete(b.serveur, 'POST', '/api/v1/depots-sources', {
    jeton: l.jeton,
    corps: {
      organisationId: l.organisationId,
      nature: 'code',
      format: 'tar.gz',
      sha256: sha(x),
      taille: x.length,
      ...o,
    },
    ...(cle !== undefined ? { cle } : {}),
  });
const post = (l: Locataire, chemin: string, corps?: unknown) =>
  requete(b.serveur, 'POST', `/api/v1/depots-sources/${chemin}`, {
    jeton: l.jeton,
    ...(corps !== undefined ? { corps } : {}),
  });
const lire = (l: Locataire, id: string) =>
  requete(b.serveur, 'GET', `/api/v1/depots-sources/${id}`, { jeton: l.jeton });
const uploadId = async (id: string): Promise<string> =>
  (await b.pool.query<{ upload_id: string }>('SELECT upload_id FROM depots_sources WHERE id = $1', [id])).rows[0]
    ?.upload_id ?? '';

describe('APP-03 — routes /depots-sources : parcours multipartie, reprise, droits', () => {
  it('APP-03 : demande, URL de parts, envoi, déclaration, assemblage, vérification — et la reprise ne renvoie que les parts manquantes', async () => {
    const l = await b.locataire();
    const x = paquet();
    const d = await demander(l, x);
    expect(d.statut, JSON.stringify(d.corps)).toBe(201);
    const id = String(d.corps['id']);
    expect(d.entetes['location']).toBe(`/api/v1/depots-sources/${id}`);
    expect(d.corps).toMatchObject({ etat: 'DEMANDE', partieOctets: PART, parties: 2 });
    const u = await post(l, `${id}/parts/urls`, { numeros: [1, 2] });
    expect(u.statut, JSON.stringify(u.corps)).toBe(200);
    expect((u.corps['parts'] as { numero: number }[]).map((p) => p.numero)).toEqual([1, 2]);
    // Envoi interrompu après la part 1 : la lecture dit ce qui est déjà là.
    st.deposerPart(await uploadId(id), 1, x.subarray(0, PART));
    expect((await lire(l, id)).corps['partiesDeposees']).toEqual([1]);
    expect((await post(l, `${id}/actions/finaliser`)).corps['code']).toBe('PARTS_MISSING');
    // Même demande : le même dépôt (reprise), on envoie la seule part qui manque.
    const reprise = await demander(l, x);
    expect(reprise.corps['id']).toBe(id);
    st.deposerPart(await uploadId(id), 2, x.subarray(PART));
    const decl = await post(l, `${id}/parts`, {
      parts: [
        { numero: 1, taille: PART, sha256: sha(x.subarray(0, PART)) },
        { numero: 2, taille: x.length - PART, sha256: sha(x.subarray(PART)) },
      ],
    });
    expect(decl.corps).toEqual({ declarees: 2, manquantes: [] });
    expect((await post(l, `${id}/actions/finaliser`)).corps['etat']).toBe('ENVOYE');
    const v = await post(l, `${id}/actions/verifier`);
    expect(v.statut, JSON.stringify(v.corps)).toBe(200);
    expect(v.corps).toMatchObject({ etat: 'VERIFIE', inventaire: { format: 'tar.gz', dockerfile: 'Dockerfile' } });
  }, 60_000);

  it('APP-03 : sans le droit applications:ecrire, aucune écriture (403) ; applications:lire suffit pour lire', async () => {
    const proprio = await b.locataire();
    const lecteur = { ...proprio, jeton: await b.jetonDe(proprio, ['applications:lire']) };
    const x = paquet();
    expect((await demander(lecteur, x)).statut).toBe(403);
    const d = await demander(proprio, x);
    const id = String(d.corps['id']);
    expect((await lire(lecteur, id)).statut).toBe(200);
    expect((await post(lecteur, `${id}/actions/verifier`)).statut).toBe(403);
    expect((await post(lecteur, `${id}/parts/urls`, { numeros: [1] })).statut).toBe(403);
    expect((await post(lecteur, `${id}/actions/construire`, {})).statut).toBe(403);
    expect(
      (await post(lecteur, `${id}/actions/appliquer-base`, { applicationId: '0192f3a0-0000-7000-8000-000000000001' }))
        .statut,
    ).toBe(403);
  });

  it('ADM-12 : cloisonnement — le dépôt d’une autre organisation est introuvable (404), jamais interdit', async () => {
    const a = await b.locataire();
    const autre = await b.locataire();
    const x = paquet();
    const id = String((await demander(a, x)).corps['id']);
    for (const r of [
      await lire(autre, id),
      await post(autre, `${id}/actions/verifier`),
      await post(autre, `${id}/parts/urls`, { numeros: [1] }),
      await post(autre, `${id}/actions/abandonner`),
    ])
      expect(r.statut).toBe(404);
    // Demander au nom d'une autre organisation : introuvable aussi.
    expect((await demander(autre, x, { organisationId: a.organisationId })).statut).toBe(404);
  });

  it('API-04 : Idempotency-Key obligatoire (400) ; la même clé rejoue la même réponse', async () => {
    const l = await b.locataire();
    const x = paquet();
    expect((await demander(l, x, {}, null)).statut).toBe(400);
    const cle = crypto.randomUUID();
    const p1 = await demander(l, x, {}, cle);
    const p2 = await demander(l, x, {}, cle);
    expect(p2.statut).toBe(201);
    expect(p2.corps['id']).toBe(p1.corps['id']);
  });

  it('APP-03 : le quota de disque de l’organisation refuse (413) ; aucun plafond fonctionnel de taille', async () => {
    const l = await b.locataire();
    const ancien = reglages;
    reglages = { ...reglages, quotaOrganisationOctets: 10 * 1024 * 1024 };
    posee(configDepots());
    try {
      const petit = Buffer.from('x'.repeat(1000));
      expect((await demander(l, petit, { format: 'tar.gz' })).statut).toBe(201);
      const r = await requete(b.serveur, 'POST', '/api/v1/depots-sources', {
        jeton: l.jeton,
        corps: {
          organisationId: l.organisationId,
          nature: 'base',
          format: 'sql',
          sha256: 'a'.repeat(64),
          taille: 11 * 1024 * 1024,
        },
      });
      expect(r.statut).toBe(413);
      expect(r.corps['code']).toBe('ORGANIZATION_DISK_QUOTA');
    } finally {
      reglages = ancien;
      posee(configDepots());
    }
    // 8 Gio : aucun plafond fonctionnel — seul le quota de l'organisation arrête (ici le quota par défaut est très élevé).
    const g = await b.locataire();
    const gros = await requete(b.serveur, 'POST', '/api/v1/depots-sources', {
      jeton: g.jeton,
      corps: {
        organisationId: g.organisationId,
        nature: 'code',
        format: 'zip',
        sha256: 'b'.repeat(64),
        taille: 8 * 1024 ** 3,
      },
    });
    expect(gros.statut, JSON.stringify(gros.corps)).toBe(201);
    expect(gros.corps).toMatchObject({ taille: 8 * 1024 ** 3, parties: 1639 });
  });

  it('APP-03 : corps invalide (format inconnu, champ en trop) → 400', async () => {
    const l = await b.locataire();
    const x = paquet();
    expect((await demander(l, x, { format: 'rar' })).statut).toBe(400);
    expect((await demander(l, x, { inconnu: 1 })).statut).toBe(400);
  });

  it('APP-05 : sans constructeur configuré, construire répond 501 « version à figer par le MOA » ; sans import, appliquer-base aussi', async () => {
    const l = await b.locataire();
    const x = paquet();
    const id = String((await demander(l, x)).corps['id']);
    st.deposerTout(await uploadId(id), x, PART);
    await post(l, `${id}/actions/finaliser`);
    await post(l, `${id}/actions/verifier`);
    const c = await post(l, `${id}/actions/construire`, {});
    expect(c.statut).toBe(501);
    expect(JSON.stringify(c.corps)).toMatch(/figer par le MOA/);
    const base = Buffer.from(`SELECT ${String(Math.random())};\n`);
    const idb = String((await demander(l, base, { nature: 'base', format: 'sql' })).corps['id']);
    st.deposerTout(await uploadId(idb), base, PART);
    await post(l, `${idb}/actions/finaliser`);
    await post(l, `${idb}/actions/verifier`);
    const ab = await post(l, `${idb}/actions/appliquer-base`, {
      applicationId: '0192f3a0-0000-7000-8000-000000000001',
    });
    expect(ab.statut).toBe(501);
  }, 60_000);

  it('APP-03 : dépôt non configuré — 501 SOURCE_DEPOSIT_NOT_CONFIGURED, rien n’est simulé', async () => {
    const l = await b.locataire();
    posee(undefined);
    try {
      const r = await demander(l, paquet());
      expect(r.statut).toBe(501);
      expect(r.corps['code']).toBe('SOURCE_DEPOSIT_NOT_CONFIGURED');
    } finally {
      posee(configDepots());
    }
  });

  it('APP-06 : GET /applications/{id}/paire — la paire en service ; une application d’une autre organisation est introuvable', async () => {
    const l = await b.locataire();
    const autre = await b.locataire();
    const app = await creerApplication(b, l);
    const vide = await requete(b.serveur, 'GET', `/api/v1/applications/${app.id}/paire`, { jeton: l.jeton });
    expect(vide.statut).toBe(200);
    expect(vide.corps).toEqual({ active: null, precedente: null });
    const p = await ouvrirPaire(
      b.pool,
      { organisationId: l.organisationId, applicationId: app.id },
      { code: `sha256:${'1'.repeat(64)}`, schema: '0001' },
    );
    await activerPaire(b.pool, { applicationId: app.id }, p.id);
    const lu = await requete(b.serveur, 'GET', `/api/v1/applications/${app.id}/paire`, { jeton: l.jeton });
    expect(lu.corps['active']).toMatchObject({ numero: 1, etat: 'ACTIVE', schema: '0001' });
    expect(
      (await requete(b.serveur, 'GET', `/api/v1/applications/${app.id}/paire`, { jeton: autre.jeton })).statut,
    ).toBe(404);
  });
});
