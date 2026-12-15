/**
 * T2-08 — câblage des routes de médias dans le point d'entrée (DAT-10, DAT-11, DAT-12) : la configuration vient de
 * l'ENVIRONNEMENT (aucune valeur réelle) ; complète, les routes répondent et la purge démarre avec le serveur ;
 * absente, elles répondent 503 ; à moitié posée, le démarrage est refusé.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { creerJeton, PORTEES } from '../../apps/api/src/domaine/jetons-api.js';
import { creerOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { mediasDeLEnvironnement } from '../../apps/api/src/infra/medias-env.js';
import { demarrer } from '../../apps/api/src/principal.js';
import type { Banc, Locataire } from './api-base.js';
import { creerApplication } from './application-essai.js';
import { baseDeTest } from './base.js';

const cle = (): { id: string; secret: string } => ({
  id: `GK${randomBytes(12).toString('hex')}`,
  secret: randomBytes(32).toString('hex'),
});
const dossier = mkdtempSync(join(tmpdir(), 'medias-env-'));
let n = 0;
const fichierCles = (applications: string[]): string => {
  const f = join(dossier, `cles-${String(++n)}.json`);
  writeFileSync(
    f,
    JSON.stringify(Object.fromEntries(applications.map((a) => [a, { servi: cle(), quarantaine: cle() }]))),
  );
  return f;
};
const envMedias = (cles: string, extra: Record<string, string> = {}): Record<string, string> => ({
  SOUVERAIN_MEDIAS_S3: 'http://garage.interne.invalid:3900',
  SOUVERAIN_MEDIAS_S3_PUBLIQUE: 'https://objets.exemple.invalid',
  SOUVERAIN_MEDIAS_REGION: 'souverain',
  SOUVERAIN_MEDIAS_CLES: cles,
  SOUVERAIN_MEDIAS_CLAMD: 'clamd.interne.invalid:3310',
  SOUVERAIN_MEDIAS_PLAFOND_APPLICATION: '100000',
  SOUVERAIN_MEDIAS_PLAFOND_LOCATAIRE: '200000',
  SOUVERAIN_MEDIAS_FICHIER_MAX: '50000',
  ...extra,
});

let base: Awaited<ReturnType<typeof baseDeTest>>;
beforeAll(async () => {
  base = await baseDeTest();
}, 120_000);
afterAll(async () => base.fermer(), 60_000);

describe('DAT-12 — configuration des médias lue de l’environnement (fail-closed)', () => {
  it('DAT-12 : sans variable SOUVERAIN_MEDIAS_*, aucune configuration (routes en 503, pas de purge)', () => {
    expect(mediasDeLEnvironnement({ SOUVERAIN_PROFIL: 'dev' }, base.pool)).toBeUndefined();
    expect(mediasDeLEnvironnement({ SOUVERAIN_MEDIAS_S3: '' }, base.pool)).toBeUndefined();
  });

  it('DAT-12 : à moitié posée, le démarrage est refusé en nommant la variable manquante ou invalide', () => {
    const f = fichierCles(['app-a']);
    const complete = envMedias(f);
    for (const nom of Object.keys(complete).filter((k) => k !== 'SOUVERAIN_MEDIAS_S3_PUBLIQUE')) {
      const reste = Object.fromEntries(Object.entries(complete).filter(([k]) => k !== nom));
      expect(() => mediasDeLEnvironnement(reste, base.pool), nom).toThrow(nom);
    }
    expect(() => mediasDeLEnvironnement(envMedias(f, { SOUVERAIN_MEDIAS_CLAMD: 'sans-port' }), base.pool)).toThrow(
      'SOUVERAIN_MEDIAS_CLAMD',
    );
    expect(() => mediasDeLEnvironnement(envMedias(f, { SOUVERAIN_MEDIAS_FICHIER_MAX: '0' }), base.pool)).toThrow(
      'SOUVERAIN_MEDIAS_FICHIER_MAX',
    );
    expect(() => mediasDeLEnvironnement(envMedias(f, { SOUVERAIN_MEDIAS_S3: 'ftp://x' }), base.pool)).toThrow(
      'SOUVERAIN_MEDIAS_S3',
    );
    const mauvais = join(dossier, 'mauvais.json');
    writeFileSync(mauvais, JSON.stringify({ 'app-a': { servi: { id: 'x', secret: 'y' }, quarantaine: cle() } }));
    expect(() => mediasDeLEnvironnement(envMedias(mauvais), base.pool)).toThrow('SOUVERAIN_MEDIAS_CLES');
    expect(() => mediasDeLEnvironnement(envMedias(join(dossier, 'absent.json')), base.pool)).toThrow(
      'SOUVERAIN_MEDIAS_CLES',
    );
  });

  it('DAT-09 : une clé par application et par compartiment — compartiments c-<app> et q-<app>, application inconnue refusée en 503, fichier relu', () => {
    const f = fichierCles(['app-a']);
    const m = mediasDeLEnvironnement(envMedias(f), base.pool);
    expect(m?.plafonds).toEqual({ application: 100_000, locataire: 200_000 });
    expect(m?.fichierOctets).toBe(50_000);
    const p = m?.portes({ locataire: 'l', application: 'app-a' });
    expect(p?.acces).toMatchObject({
      base: 'https://objets.exemple.invalid',
      region: 'souverain',
      compartimentQuarantaine: 'q-app-a',
    });
    expect(() => m?.portes({ locataire: 'l', application: 'app-b' })).toThrow('stockage des médias non provisionné');
    // Application ajoutée au fichier : prise en compte sans redémarrage.
    writeFileSync(
      f,
      JSON.stringify({ 'app-a': { servi: cle(), quarantaine: cle() }, 'app-b': { servi: cle(), quarantaine: cle() } }),
    );
    const futur = new Date(Date.now() + 5000);
    utimesSync(f, futur, futur);
    expect(m?.portes({ locataire: 'l', application: 'app-b' }).acces.compartimentQuarantaine).toBe('q-app-b');
  });
});

describe('DAT-10, DAT-12 — le point d’entrée câble les routes /media/* et la purge', () => {
  const jetonDe = async (): Promise<Locataire> => {
    const ident = `loc-${randomBytes(5).toString('hex')}`;
    const ctx = { auteur: 'essai:medias-env', correlation: randomBytes(8).toString('hex') };
    return transaction(base.pool, async (c) => {
      const organisationId = await creerOrganisation(c, ctx, ident, ident);
      const u = await c.query<{ id: string }>(
        "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'locataires') RETURNING id",
        [ident],
      );
      const utilisateurId = u.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: utilisateurId,
        version: 1,
        type: 'utilisateur.cree',
        donnees: {},
        correlation: 'medias-env',
      });
      await c.query(
        "INSERT INTO appartenances (utilisateur_id, organisation_id, role) VALUES ($1, $2, 'proprietaire')",
        [utilisateurId, organisationId],
      );
      const r = await creerJeton(c, ctx, {
        organisationId,
        creePar: utilisateurId,
        nom: 'essai',
        portees: PORTEES,
        dureeJours: 1,
      });
      return { organisationId, utilisateurId, jeton: r.jeton };
    });
  };
  const envServeur = (extra: Record<string, string>): Record<string, string> => ({
    SOUVERAIN_PROFIL: 'dev',
    SOUVERAIN_PG_MIGRATION: base.url,
    SOUVERAIN_PG_APP: base.urlApp,
    SOUVERAIN_ECOUTE: '127.0.0.1:0',
    ...extra,
  });
  const envoyer = (adresse: string, jeton: string, appId: string) =>
    fetch(`${adresse}/api/v1/applications/${appId}/media/uploads`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${jeton}`,
        'content-type': 'application/json',
        'idempotency-key': crypto.randomUUID(),
      },
      body: JSON.stringify({ cle: 'media/a.png', type: 'image/png', taille: 3000 }),
    });
  const usage = async (organisationId: string): Promise<number> =>
    Number(
      (
        await base.proprietaire.query<{ octets: string }>(
          'SELECT octets FROM usage_locataire WHERE organisation_id = $1',
          [organisationId],
        )
      ).rows[0]?.octets ?? 0,
    );

  it('DAT-10 et DAT-12 : configuration valide → les routes répondent (URL présignée de quarantaine) et la purge démarre ; configuration absente → 503', async () => {
    const l = await jetonDe();
    const app = await creerApplication({ pool: base.pool } as Banc, l);
    const avec = await demarrer(
      envServeur(envMedias(fichierCles([app.technique]), { SOUVERAIN_MEDIAS_PURGE_MS: '100' })),
      { surveillanceMs: 60_000, alertesMs: 60_000 },
    );
    try {
      const r = await envoyer(avec.adresse, l.jeton, app.id);
      const corps = (await r.json()) as Record<string, unknown>;
      expect(r.status, JSON.stringify(corps)).toBe(201);
      const url = new URL(String(corps['url']));
      expect(url.origin).toBe('https://objets.exemple.invalid');
      expect(url.pathname).toBe(`/q-${app.technique}/q/${String(corps['reservation'])}`);
      expect(await usage(l.organisationId)).toBe(3000);
      // La purge est démarrée par le point d'entrée : une réservation échue est rendue sans autre action.
      await base.proprietaire.query(
        "UPDATE reservations_stockage SET echeance = now() - interval '1 minute' WHERE organisation_id = $1",
        [l.organisationId],
      );
      await expect.poll(() => usage(l.organisationId), { timeout: 15_000 }).toBe(0);
    } finally {
      await avec.fermer();
    }
    const sans = await demarrer(envServeur({}), { surveillanceMs: 60_000, alertesMs: 60_000 });
    try {
      const r = await envoyer(sans.adresse, l.jeton, app.id);
      expect(r.status).toBe(503);
    } finally {
      await sans.fermer();
    }
  }, 120_000);

  it('DAT-12 : une configuration incomplète refuse le démarrage', async () => {
    await expect(demarrer(envServeur({ SOUVERAIN_MEDIAS_S3: 'http://garage.interne.invalid:3900' }))).rejects.toThrow(
      'SOUVERAIN_MEDIAS_',
    );
  });
});
