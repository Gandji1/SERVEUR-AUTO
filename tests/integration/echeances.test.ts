/**
 * PKI-05 — alerte d'expiration BRANCHÉE en production : inventaire en base, tâche périodique, une seule alerte par
 * certificat et par seuil (INV-07), bornes à la seconde. Certificats réels et éphémères (cérémonie d'essai, ENG-10),
 * PostgreSQL réel ; l'horloge est injectée (`maintenant`), jamais une attente.
 */
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inscrireCertificats, surveillerEcheances } from '../../apps/api/src/domaine/echeances.js';
import { lireChainePem, type EmettreAlerte } from '../../apps/api/src/domaine/pki.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { demarrer } from '../../apps/api/src/principal.js';
import { ouvrirAtelier, type Atelier } from '../securite/pki-outils.js';
import { baseDeTest } from './base.js';

const JOUR = 86_400_000;
const fin = (c: X509Certificate): number => new Date(c.validTo).getTime();

let a: Atelier;
let pool: pg.Pool;
let fermer: () => Promise<void>;
let racine: X509Certificate;
let inter: X509Certificate;
let site: X509Certificate;

beforeAll(async () => {
  a = ouvrirAtelier();
  a.lancer('racine', ['racine']);
  a.lancer('intermediaire', ['racine', 'inter']);
  a.lancer('feuille', ['inter', 'site.bni', 'DNS:site.bni', '30']);
  racine = a.cert('racine');
  inter = a.cert('inter');
  site = a.cert('site.bni');
  ({ pool, fermer } = await baseDeTest());
  await transaction(pool, (c) => inscrireCertificats(c, [racine, inter, site]));
}, 120_000);
afterAll(async () => {
  a.nettoyer();
  await fermer();
}, 60_000);

interface Recu {
  niveau: string;
  message: string;
  champs: Record<string, unknown>;
}
const tour = async (maintenant: number): Promise<Recu[]> => {
  const recus: Recu[] = [];
  const emettre: EmettreAlerte = (niveau, message, champs) => void recus.push({ niveau, message, champs });
  await surveillerEcheances(pool, new Date(maintenant), emettre);
  return recus;
};
const lignes = async (): Promise<number> =>
  Number((await pool.query<{ n: string }>('SELECT count(*) AS n FROM alertes_certificats')).rows[0]?.n);

describe('PKI-05 — inventaire et alertes d’échéance', () => {
  it('PKI-05 : l’inventaire est idempotent et refuse toute clé privée', async () => {
    expect(await transaction(pool, (c) => inscrireCertificats(c, [racine, inter, site]))).toBe(0);
    expect((await pool.query('SELECT 1 FROM inventaire_certificats')).rowCount).toBe(3);
    const cle = readFileSync(join(a.dossier, 'inter', 'cle.pem'), 'utf8');
    expect(() => lireChainePem([cle])).toThrow('clé privée');
    expect(() => lireChainePem([`${a.cert('inter').toString()}${cle}`])).toThrow('clé privée');
    await expect(
      pool.query(
        `INSERT INTO inventaire_certificats (empreinte, role, sujet, fin_validite, pem)
         VALUES ($1, 'site', 'x', now(), $2)`,
        [`${'AA:'.repeat(31)}AA`, `-----BEGIN CERTIFICATE-----\n${cle}`],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('PKI-05 : à exactement 10 jours, pas d’alerte ; une seconde de moins, une alerte — émise une seule fois, même en concurrence', async () => {
    expect(await tour(fin(site) - 10 * JOUR - 1000)).toEqual([]);
    expect(await tour(fin(site) - 10 * JOUR)).toEqual([]);
    expect(await lignes()).toBe(0);
    // Trois instances simultanées à la seconde du seuil : une seule alerte au total (INV-07).
    const tours = await Promise.all([1, 2, 3].map(() => tour(fin(site) - 10 * JOUR + 1000)));
    const recus = tours.flat();
    expect(recus).toHaveLength(1);
    expect(recus[0]).toMatchObject({
      niveau: 'alerte',
      champs: { role: 'site', seuilJours: 10, empreinte: site.fingerprint256 },
    });
    expect(await lignes()).toBe(1);
    // Rejouer (même instant, plus tard, redémarrage) n'alerte plus pour ce certificat et ce seuil.
    expect(await tour(fin(site) - 10 * JOUR + 1000)).toEqual([]);
    expect(await tour(fin(site) - 5 * JOUR)).toEqual([]);
    expect(await lignes()).toBe(1);
  });

  it('PKI-05 : à l’expiration, une erreur est émise une fois ; l’intermédiaire alerte sous 180 jours, pas à 180 jours pile', async () => {
    const expire = await tour(fin(site) + 1000);
    expect(expire).toHaveLength(1);
    expect(expire[0]).toMatchObject({ niveau: 'erreur', champs: { role: 'site', empreinte: site.fingerprint256 } });
    expect(await tour(fin(site) + 2000)).toEqual([]);
    // Le site expiré est déjà signalé deux fois ; seul l'intermédiaire est nouveau.
    expect(await tour(fin(inter) - 180 * JOUR)).toEqual([]);
    const sous = await tour(fin(inter) - 180 * JOUR + 1000);
    expect(sous).toHaveLength(1);
    expect(sous[0]).toMatchObject({
      niveau: 'alerte',
      champs: { role: 'intermediaire', seuilJours: 180, empreinte: inter.fingerprint256 },
    });
    expect(await tour(fin(inter) - 180 * JOUR + 1000)).toEqual([]);
    expect(await lignes()).toBe(3);
  });
});

describe('PKI-05 — tâche périodique de demarrer', () => {
  it('PKI-05 : le serveur démarré inscrit la chaîne publiée et alerte une fois la racine sous 180 jours', async () => {
    const court = ouvrirAtelier();
    const base = await baseDeTest();
    let s: Awaited<ReturnType<typeof demarrer>> | undefined;
    try {
      court.lancer('racine', ['racine', '100']);
      court.lancer('intermediaire', ['racine', 'inter']);
      const chaine = readFileSync(join(court.dossier, 'inter', 'chaine.pem'), 'utf8');
      s = await demarrer(
        {
          SOUVERAIN_PROFIL: 'dev',
          SOUVERAIN_PG_MIGRATION: base.url,
          SOUVERAIN_PG_APP: base.urlApp,
          SOUVERAIN_ECOUTE: '127.0.0.1:0',
          SOUVERAIN_CHAINE_PUBLIEE: chaine,
        },
        { surveillanceMs: 60_000, alertesMs: 60_000, echeancesMs: 100 },
      );
      await expect
        .poll(
          async () =>
            (
              await base.pool.query<{ role: string }>(
                `SELECT i.role FROM alertes_certificats a JOIN inventaire_certificats i USING (empreinte)`,
              )
            ).rows.map((r) => r.role),
          { timeout: 15_000 },
        )
        .toEqual(['racine']);
      expect((await base.pool.query('SELECT 1 FROM inventaire_certificats')).rowCount).toBe(2);
    } finally {
      await s?.fermer();
      await base.fermer();
      court.nettoyer();
    }
  }, 120_000);
});
