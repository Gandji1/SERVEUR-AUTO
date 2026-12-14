/**
 * T2-03 — extensions alignées sur la VRAIE base : DNS-18 (refus des étiquettes trompeuses, surveillance des noms
 * proches) et DNS-19 (seul un signalement qualifié suspend un nom, avec mesure du délai de 24 h).
 */
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import {
  ajouterNomNotoire,
  attribuer,
  reserver,
  retirerNomNotoire,
  suspendreSurSignalementQualifie,
  type SignalHameconnage,
} from '../../apps/api/src/domaine/noms.js';
import { creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import { certificatPublicInterdit } from '../../contracts/src/hameconnage.js';
import { extensionsAlignees } from '../../apps/api/src/domaine/extensions.js';
import { baseDeTest } from './base.js';

let b: Awaited<ReturnType<typeof baseDeTest>>;
let pool: pg.Pool;
let alignee = '';
let libre = '';
let titulaireId = '';
const ctx = (): Contexte => ({ auteur: 'essai:hameconnage', correlation: randomBytes(6).toString('hex') });
const suffixe = (): string => randomBytes(3).toString('hex');

async function creerExtensionDirecte(c: pg.PoolClient, nom: string, createur: string): Promise<string> {
  const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
    nom,
    createur,
  ]);
  const id = e.rows[0]?.id ?? '';
  await enregistrerEvenement(c, {
    agregatType: 'extension',
    agregatId: id,
    version: 1,
    type: 'extension.creee',
    donnees: {},
    correlation: nom,
  });
  return id;
}

beforeAll(async () => {
  b = await baseDeTest();
  pool = b.pool;
  await transaction(pool, async (c) => {
    const ident = `essai-${randomBytes(4).toString('hex')}`;
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [ident],
    );
    const uid = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: uid,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: ident,
    });
    alignee = await creerExtensionDirecte(c, 'nete', uid);
    libre = await creerExtensionDirecte(c, 'bni', uid);
  });
  titulaireId = await transaction(pool, (c) =>
    creerOrganisation(c, ctx(), `o${randomBytes(5).toString('hex')}`, 'Org'),
  );
}, 180_000);
afterAll(async () => {
  await b.fermer();
});

describe('T2-03 — extensions alignées', () => {
  it('DNS-18 a : une étiquette notoire, proche ou confusable est refusée (422) dans une extension alignée', async () => {
    for (const e of ['paypal', 'paypa1', 'rnicrosoft', 'gooogle', 'pay-pal']) {
      const err = await transaction(pool, (c) => reserver(c, ctx(), e, alignee)).catch((x: unknown) => x);
      expect(err, e).toMatchObject({ code: 'LABEL_DECEPTIVE', statut: 422 });
    }
    const lignes = await pool.query("SELECT 1 FROM noms WHERE extension_id = $1 AND etiquette = 'paypal'", [alignee]);
    expect(lignes.rowCount).toBe(0);
  });

  it('DNS-18 a : la même étiquette reste admise hors extension alignée, et une étiquette honnête l’est dans l’alignée', async () => {
    expect((await transaction(pool, (c) => reserver(c, ctx(), 'paypal', libre))).etat).toBe('RESERVE');
    expect((await transaction(pool, (c) => reserver(c, ctx(), `boulangerie-${suffixe()}`, alignee))).etat).toBe(
      'RESERVE',
    );
  });

  it('DNS-18 d : un nom proche d’un nom déjà enregistré est admis mais signalé à l’audit', async () => {
    const base = `atelier${suffixe()}`;
    await transaction(pool, (c) => reserver(c, ctx(), base, alignee));
    const voisin = await transaction(pool, (c) => reserver(c, ctx(), `${base}x`, alignee));
    const r = await pool.query<{ apres: { proches: string[] } }>(
      "SELECT apres FROM journal_audit WHERE action = 'nom.proche_signale' AND ressource = $1",
      [`nom/${voisin.id}`],
    );
    expect(r.rows[0]?.apres.proches).toEqual([base]);
    const seul = await transaction(pool, (c) => reserver(c, ctx(), `cooperative${suffixe()}zz`, alignee));
    const r2 = await pool.query("SELECT 1 FROM journal_audit WHERE action = 'nom.proche_signale' AND ressource = $1", [
      `nom/${seul.id}`,
    ]);
    expect(r2.rowCount).toBe(0);
  });

  it('DNS-18 b : les extensions alignées lues en base alimentent le refus de tout certificat public', async () => {
    const xs = await extensionsAlignees(pool);
    expect(xs.has('nete')).toBe(true);
    expect(xs.has('bni')).toBe(false);
    expect(certificatPublicInterdit('boutique.nete', xs)).toBe(true);
    expect(certificatPublicInterdit('boutique.bni', xs)).toBe(false);
  });

  it('DNS-18 d : un nom d’une AUTRE extension, avec tirets ou rn/vv, est signalé (imiter un .bni en .nete)', async () => {
    const base = `cotonou${suffixe()}`;
    await transaction(pool, (c) => reserver(c, ctx(), base, libre));
    const imite = await transaction(pool, (c) => reserver(c, ctx(), base.replace('cotonou', 'cot-onou'), alignee));
    const r = await pool.query<{ apres: { proches: string[] } }>(
      "SELECT apres FROM journal_audit WHERE action = 'nom.proche_signale' AND ressource = $1",
      [`nom/${imite.id}`],
    );
    expect(r.rows[0]?.apres.proches).toEqual([`${base}.bni`]);
    const m = `mamma${suffixe()}`;
    await transaction(pool, (c) => reserver(c, ctx(), m, alignee));
    const rn = await transaction(pool, (c) => reserver(c, ctx(), m.replace('mamma', 'rnarnrna'), alignee));
    const r2 = await pool.query<{ apres: { proches: string[] } }>(
      "SELECT apres FROM journal_audit WHERE action = 'nom.proche_signale' AND ressource = $1",
      [`nom/${rn.id}`],
    );
    expect(r2.rows[0]?.apres.proches).toEqual([m]);
    // Le même mot dans l'autre extension est l'imitation la plus directe : signalé aussi.
    const meme = `identique${suffixe()}`;
    await transaction(pool, (c) => reserver(c, ctx(), meme, libre));
    const n = await transaction(pool, (c) => reserver(c, ctx(), meme, alignee));
    const r3 = await pool.query<{ apres: { proches: string[] } }>(
      "SELECT apres FROM journal_audit WHERE action = 'nom.proche_signale' AND ressource = $1",
      [`nom/${n.id}`],
    );
    expect(r3.rows[0]?.apres.proches).toEqual([`${meme}.bni`]);
  });

  it('DNS-18 c/d : un nom notoire contenu (paypal-connexion, apple-id, impots-gouv) est admis mais signalé à l’audit et à l’alerte', async () => {
    const alertes: SignalHameconnage[] = [];
    for (const [e, attendu] of [
      [`paypal-connexion-${suffixe()}`, ['paypal']],
      [`apple-id-${suffixe()}`, ['apple']],
      [`impots-gouv-${suffixe()}`, ['gouv', 'impots']],
    ] as const) {
      const n = await transaction(pool, (c) => reserver(c, ctx(), e, alignee, { alerter: (sg) => alertes.push(sg) }));
      const r = await pool.query<{ apres: { notoires: string[] } }>(
        "SELECT apres FROM journal_audit WHERE action = 'nom.notoire_inclus' AND ressource = $1",
        [`nom/${n.id}`],
      );
      expect(r.rows[0]?.apres.notoires, e).toEqual(attendu);
    }
    expect(alertes.map((a) => a.type)).toEqual(['nom.notoire_inclus', 'nom.notoire_inclus', 'nom.notoire_inclus']);
    // Hors extension alignée : aucune surveillance.
    const l = await transaction(pool, (c) => reserver(c, ctx(), `paypal-boutique${suffixe()}`, libre));
    expect(
      (
        await pool.query("SELECT 1 FROM journal_audit WHERE action = 'nom.notoire_inclus' AND ressource = $1", [
          `nom/${l.id}`,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it('DNS-18 a : la liste des noms notoires est ADMINISTRABLE en base : un nom ajouté est refusé, retiré il est admis', async () => {
    const mot = `marque${suffixe()}`;
    expect((await transaction(pool, (c) => reserver(c, ctx(), mot, alignee))).etat).toBe('RESERVE');
    const mot2 = `enseigne${suffixe()}`;
    await expect(
      transaction(pool, (c) => ajouterNomNotoire(c, ctx(), ['support'], mot2, 'marque')),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await transaction(pool, (c) => ajouterNomNotoire(c, ctx(), ['super_administrateur'], mot2, 'marque'));
    await expect(transaction(pool, (c) => reserver(c, ctx(), mot2, alignee))).rejects.toMatchObject({
      code: 'LABEL_DECEPTIVE',
    });
    await expect(transaction(pool, (c) => reserver(c, ctx(), `${mot2}x`, alignee))).rejects.toMatchObject({
      code: 'LABEL_DECEPTIVE',
    });
    await expect(
      transaction(pool, (c) => retirerNomNotoire(c, ctx(), ['super_administrateur'], mot2, 'court')),
    ).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    await transaction(pool, (c) =>
      retirerNomNotoire(c, ctx(), ['super_administrateur'], mot2, 'retiré après contestation'),
    );
    expect((await transaction(pool, (c) => reserver(c, ctx(), mot2, alignee))).etat).toBe('RESERVE');
    expect(
      (
        await pool.query("SELECT 1 FROM journal_audit WHERE action = 'nom.notoire_ajoute' AND ressource = $1", [
          `notoire/${mot2}`,
        ])
      ).rowCount,
    ).toBe(1);
  });

  it('DNS-19 : seul le SUPPORT, avec une décision motivée, suspend un nom ; auteur tracé ; le délai de 24 h est mesuré', async () => {
    const n = await transaction(pool, (c) => reserver(c, ctx(), `imitation${suffixe()}`, alignee));
    const actif = await transaction(pool, (c) => attribuer(c, ctx(), n.id, titulaireId));
    const brut = { recuLe: new Date(), motif: 'signalement brut non examiné' };
    for (const roles of [[], ['auditeur'], ['proprietaire'], ['developpeur']] as const)
      await expect(
        transaction(pool, (c) => suspendreSurSignalementQualifie(c, ctx(), actif.id, roles, brut)),
      ).rejects.toMatchObject({ code: 'SUPPORT_REQUIRED', statut: 403 });
    await expect(
      transaction(pool, (c) =>
        suspendreSurSignalementQualifie(c, ctx(), actif.id, ['support'], { ...brut, motif: 'court' }),
      ),
    ).rejects.toMatchObject({ code: 'REPORT_REASON_REQUIRED' });
    expect((await pool.query<{ etat: string }>('SELECT etat FROM noms WHERE id = $1', [actif.id])).rows[0]?.etat).toBe(
      'ACTIF',
    );
    const r = await transaction(pool, (c) =>
      suspendreSurSignalementQualifie(c, { ...ctx(), auteur: 'support:alice' }, actif.id, ['support'], {
        recuLe: new Date(Date.now() - 2 * 3_600_000),
        motif: 'imitation avérée d’un service tiers',
      }),
    );
    expect(r.nom.etat).toBe('SUSPENDU');
    expect(r.dansLeDelai).toBe(true);
    const trace = await pool.query<{ auteur: string; apres: { qualifiePar: string } }>(
      "SELECT auteur, apres FROM journal_audit WHERE action = 'nom.suspendu_sur_signalement' AND ressource = $1",
      [`nom/${actif.id}`],
    );
    expect(trace.rows[0]).toMatchObject({ auteur: 'support:alice', apres: { qualifiePar: 'support:alice' } });
    const n2 = await transaction(pool, (c) => reserver(c, ctx(), `tardif${suffixe()}`, alignee));
    const a2 = await transaction(pool, (c) => attribuer(c, ctx(), n2.id, titulaireId));
    const tard = await transaction(pool, (c) =>
      suspendreSurSignalementQualifie(c, ctx(), a2.id, ['support'], {
        recuLe: new Date(Date.now() - 30 * 3_600_000),
        motif: 'imitation avérée, traitée tardivement',
      }),
    );
    expect(tard.dansLeDelai).toBe(false);
  });
});
