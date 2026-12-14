/**
 * PKI-05 — alerte d'expiration BRANCHÉE en production : inventaire en base, tâche périodique, une seule alerte par
 * certificat et par seuil (INV-07), bornes à la seconde. Certificats réels et éphémères (cérémonie d'essai, ENG-10),
 * PostgreSQL réel ; l'horloge est injectée (`maintenant`), jamais une attente.
 */
import { X509Certificate, randomBytes } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { inscrireCertificats, surveillerEcheances } from '../../apps/api/src/domaine/echeances.js';
import { lireChainePem, type EmettreAlerte } from '../../apps/api/src/domaine/pki.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { demarrer } from '../../apps/api/src/principal.js';
import { ouvrirAtelier, type Atelier } from '../securite/pki-outils.js';
import { baseDeTest } from './base.js';
import { autoriserExtensions, signataire } from './liste-signee.js';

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

describe('PKI-06 — POST /extensions sur le serveur lancé par demarrer', () => {
  it('PKI-06 : SOUVERAIN_CHAINE_PUBLIEE atteint la route (201 nom couvert, 422 EXTENSION_CHAIN_REQUIRED sinon)', async () => {
    const KC = inject('keycloakUrl');
    const suffixe = randomBytes(4).toString('hex');
    const realm = `plateforme-pki06-${suffixe}`;
    const couvert = `pki06${suffixe}`;
    const hors = `hors${suffixe}`;
    const liste = signataire();
    const atelier = ouvrirAtelier({ extensions: [couvert] });
    const base = await baseDeTest();
    const cles = join(atelier.dossier, 'cles-configuration.pem');
    let s: Awaited<ReturnType<typeof demarrer>> | undefined;
    const kc = async (chemin: string, methode = 'GET', corps?: unknown, jeton?: string): Promise<unknown> => {
      const r = await fetch(`${KC}/admin/realms${chemin}`, {
        method: methode,
        headers: { authorization: `Bearer ${jeton ?? ''}`, 'content-type': 'application/json' },
        ...(corps !== undefined ? { body: JSON.stringify(corps) } : {}),
      });
      if (!r.ok) throw new Error(`${methode} ${chemin} : ${String(r.status)}`);
      const t = await r.text();
      return t === '' ? undefined : (JSON.parse(t) as unknown);
    };
    const jeton = async (reino: string, client: string, user: string, mdp: string): Promise<string> => {
      const r = await fetch(`${KC}/realms/${reino}/protocol/openid-connect/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'password',
          client_id: client,
          username: user,
          password: mdp,
          scope: 'openid',
        }),
      });
      return ((await r.json()) as { access_token: string }).access_token;
    };
    let admin: string;
    try {
      atelier.lancer('racine', ['racine']);
      atelier.lancer('intermediaire', ['racine', 'inter']);
      writeFileSync(cles, liste.pem);
      admin = await jeton('master', 'admin-cli', 'admin', inject('keycloakAdmin'));
      await kc(
        '',
        'POST',
        {
          realm,
          enabled: true,
          accessTokenLifespan: 300,
          clients: [
            {
              clientId: 'souverain-panneau',
              publicClient: true,
              directAccessGrantsEnabled: true,
              standardFlowEnabled: false,
              protocolMappers: [
                {
                  name: 'audience',
                  protocol: 'openid-connect',
                  protocolMapper: 'oidc-audience-mapper',
                  config: { 'included.custom.audience': 'souverain-api', 'access.token.claim': 'true' },
                },
              ],
            },
          ],
        },
        admin,
      );
      const mdp = randomBytes(12).toString('hex');
      await kc(
        `/${realm}/users`,
        'POST',
        {
          username: 'sa1',
          enabled: true,
          emailVerified: true,
          email: 'sa1@essai.invalid',
          firstName: 'Essai',
          lastName: 'sa1',
          credentials: [{ type: 'password', value: mdp, temporary: false }],
        },
        admin,
      );
      const sujet = (
        (await kc(`/${realm}/users?username=sa1&exact=true`, 'GET', undefined, admin)) as { id: string }[]
      )[0]?.id;
      await transaction(base.pool, async (c) => {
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
        await c.query("INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, 'super_administrateur')", [id]);
      });
      await autoriserExtensions(base.pool, [couvert, hors], liste);
      s = await demarrer(
        {
          SOUVERAIN_PROFIL: 'dev',
          SOUVERAIN_PG_MIGRATION: base.url,
          SOUVERAIN_PG_APP: base.urlApp,
          SOUVERAIN_ECOUTE: '127.0.0.1:0',
          SOUVERAIN_CHAINE_PUBLIEE: readFileSync(join(atelier.dossier, 'inter', 'chaine.pem'), 'utf8'),
          SOUVERAIN_CLES_CONFIGURATION: cles,
          SOUVERAIN_OIDC_EMETTEUR: `${KC}/realms/${realm}`,
        },
        { surveillanceMs: 60_000, alertesMs: 60_000, echeancesMs: 60_000 },
      );
      const creer = async (nom: string): Promise<{ statut: number; code: unknown }> => {
        const r = await fetch(`${s?.adresse ?? ''}/api/v1/extensions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${await jeton(realm, 'souverain-panneau', 'sa1', mdp)}`,
            'content-type': 'application/json',
            'idempotency-key': crypto.randomUUID(),
          },
          body: JSON.stringify({ nom }),
        });
        const corps = (await r.json()) as { code?: unknown };
        return { statut: r.status, code: corps.code };
      };
      expect((await creer(couvert)).statut).toBe(201);
      expect(await creer(hors)).toEqual({ statut: 422, code: 'EXTENSION_CHAIN_REQUIRED' });
      expect((await base.pool.query('SELECT 1 FROM extensions WHERE nom = $1', [hors])).rowCount).toBe(0);
    } finally {
      await s?.fermer();
      await base.fermer();
      const adminFin = await jeton('master', 'admin-cli', 'admin', inject('keycloakAdmin'));
      await kc(`/${realm}`, 'DELETE', undefined, adminFin).catch(() => undefined);
      atelier.nettoyer();
      rmSync(cles, { force: true });
    }
  }, 180_000);
});
