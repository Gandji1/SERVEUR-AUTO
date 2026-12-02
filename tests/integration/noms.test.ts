/**
 * T2-01 — registre des noms sur la VRAIE base : unicité garantie par la base (DNS-03), réservation atomique
 * sous concurrence réelle (DNS-06), fonctions du cycle de vie (DNS-04), durées paramétrables et transitions
 * journalisées (DNS-05), et instance unique en écriture dans la région mère (CLU-02).
 */
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MACHINES } from '../../contracts/src/index.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import {
  attribuer,
  avancerEcheances,
  changerNom,
  disponible,
  renouveler,
  reserver,
  type Nom,
} from '../../apps/api/src/domaine/noms.js';
import { creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import { baseDeTest } from './base.js';

let b: Awaited<ReturnType<typeof baseDeTest>>;
let pool: pg.Pool;
let extensionId = '';
let titulaireId = '';
const ctx = (): Contexte => ({ auteur: 'essai:registre', correlation: randomBytes(6).toString('hex') });
const etiquette = (): string => `n${randomBytes(5).toString('hex')}`;

beforeAll(async () => {
  b = await baseDeTest();
  pool = b.pool;
  // Une extension et un titulaire réels : le registre ne les invente pas (clés étrangères).
  extensionId = await transaction(pool, async (c) => {
    const ident = `essai-${randomBytes(4).toString('hex')}`;
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [ident],
    );
    const utilisateurId = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: utilisateurId,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: ident,
    });
    const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
      `x${randomBytes(4).toString('hex')}`,
      utilisateurId,
    ]);
    const id = e.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: id,
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: ident,
    });
    return id;
  });
  titulaireId = await transaction(pool, (c) =>
    creerOrganisation(c, ctx(), `o${randomBytes(5).toString('hex')}`, 'Org'),
  );
}, 180_000);
afterAll(async () => {
  await b.fermer();
});

describe('T2-01 — registre des noms', () => {
  it('DNS-03 : l’unicité d’un nom est garantie par la BASE, pas par le code appelant', async () => {
    const e = etiquette();
    await transaction(pool, (c) => reserver(c, ctx(), e, extensionId));
    // Insertion directe, sans passer par le domaine : la contrainte doit refuser.
    await expect(
      pool.query('INSERT INTO noms (etiquette, extension_id) VALUES ($1, $2)', [e, extensionId]),
    ).rejects.toMatchObject({ constraint: 'noms_unicite' });
  });

  it('DNS-06 : 1 000 réservations concurrentes du même nom — un seul gagnant, les autres en conflit', async () => {
    const e = etiquette();
    const tentatives = Array.from({ length: 1000 }, () =>
      transaction(pool, (c) => reserver(c, ctx(), e, extensionId)).then(
        (n) => ({ ok: true as const, n }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
    );
    const r = await Promise.all(tentatives);
    const gagnants = r.filter((x) => x.ok);
    expect(gagnants, 'une réservation et une seule doit réussir').toHaveLength(1);
    // Les perdants reçoivent un conflit métier, jamais une erreur technique ni un succès silencieux.
    for (const x of r) {
      if (x.ok) continue;
      const err = x.err as { code?: string; statut?: number };
      expect([err.code, err.statut], JSON.stringify(err)).toEqual(['NAME_TAKEN', 409]);
    }
    const lignes = await pool.query('SELECT 1 FROM noms WHERE etiquette = $1 AND extension_id = $2', [e, extensionId]);
    expect(lignes.rowCount).toBe(1);
  }, 180_000);

  it('DNS-04 : disponibilité, réservation, attribution, renouvellement — et la génération change à l’attribution (E-15)', async () => {
    const e = etiquette();
    expect(await transaction(pool, (c) => disponible(c, e, extensionId))).toBe(true);
    const n = await transaction(pool, (c) => reserver(c, ctx(), e, extensionId));
    expect(n.etat).toBe('RESERVE');
    expect(n.generation).toBe(0);
    expect(await transaction(pool, (c) => disponible(c, e, extensionId))).toBe(false);
    const actif = await transaction(pool, (c) => attribuer(c, ctx(), n.id, titulaireId));
    expect(actif.etat).toBe('ACTIF');
    expect(actif.titulaire_id).toBe(titulaireId);
    expect(actif.generation, 'la génération doit changer à l’attribution (E-15)').toBe(1);
    const avant = actif.echeance?.getTime() ?? 0;
    const renouvele = await transaction(pool, (c) => renouveler(c, ctx(), n.id));
    expect(renouvele.etat).toBe('ACTIF');
    expect((renouvele.echeance?.getTime() ?? 0) >= avant, 'le renouvellement repousse l’échéance').toBe(true);
  });

  it('DNS-05 : les durées viennent des paramètres, et chaque transition est horodatée, attribuée et journalisée', async () => {
    // Les valeurs par défaut sont celles de la machine : la base ne diverge pas du contrat.
    const p = await pool.query<{ cle: string; valeur: string }>(
      "SELECT cle, valeur::text AS valeur FROM parametres_registre WHERE cle IN ('duree_reservation','duree_active')",
    );
    const valeurs = Object.fromEntries(p.rows.map((r) => [r.cle, r.valeur]));
    expect(MACHINES.nom.etats['RESERVE']?.['duree']).toBe('P3D');
    expect(valeurs['duree_reservation']).toContain('3 days');
    expect(MACHINES.nom.etats['ACTIF']?.['duree']).toBe('P1Y');
    expect(valeurs['duree_active']).toContain('1 year');

    // Une durée changée s'applique sans redéploiement : la réservation suivante la prend.
    await b.proprietaire.query(
      "UPDATE parametres_registre SET valeur = interval 'P1D' WHERE cle = 'duree_reservation'",
    );
    const n = await transaction(pool, (c) => reserver(c, ctx(), etiquette(), extensionId));
    const jours = ((n.echeance?.getTime() ?? 0) - Date.now()) / 86_400_000;
    expect(jours, 'la durée paramétrée n’est pas appliquée').toBeGreaterThan(0.5);
    expect(jours).toBeLessThan(1.5);
    await b.proprietaire.query(
      "UPDATE parametres_registre SET valeur = interval 'P3D' WHERE cle = 'duree_reservation'",
    );

    const journal = await pool.query<{ evenement: string; etat_avant: string; etat_apres: string; auteur: string }>(
      'SELECT evenement, etat_avant, etat_apres, auteur FROM journal_noms WHERE nom_id = $1 ORDER BY date',
      [n.id],
    );
    expect(journal.rows).toEqual([
      { evenement: 'reserver', etat_avant: 'DISPONIBLE', etat_apres: 'RESERVE', auteur: 'essai:registre' },
    ]);
  });

  it('DNS-04 et E-15 : un nom expiré traverse grâce, rétention et quarantaine avant de redevenir disponible', async () => {
    const e = etiquette();
    const n = await transaction(pool, (c) => reserver(c, ctx(), e, extensionId));
    await transaction(pool, (c) => attribuer(c, ctx(), n.id, titulaireId));
    const etats: string[] = [];
    for (const attendu of ['EXPIRATION_PROCHE', 'GRACE', 'RETENTION', 'QUARANTAINE', 'DISPONIBLE']) {
      // L'échéance est ramenée dans le passé : le réconciliateur fait avancer le nom d'un seul état par cycle.
      await b.proprietaire.query("UPDATE noms SET echeance = now() - interval '1 second' WHERE id = $1", [n.id]);
      await transaction(pool, (c) => avancerEcheances(c, ctx()));
      const r = await pool.query<{ etat: string }>('SELECT etat FROM noms WHERE id = $1', [n.id]);
      etats.push(r.rows[0]?.etat ?? '');
      expect(etats.at(-1), `attendu ${attendu}`).toBe(attendu);
    }
    // Aucune suppression : la ligne existe toujours, et le nom est de nouveau réservable.
    expect(await transaction(pool, (c) => disponible(c, e, extensionId))).toBe(true);
    const repris = await transaction(pool, (c) => reserver(c, ctx(), e, extensionId));
    expect(repris.id, 'le nom repris garde sa ligne et son histoire').toBe(n.id);
  });

  it('DNS-04 : une transition hors machine est refusée (409), sans toucher l’état', async () => {
    const n = await transaction(pool, (c) => reserver(c, ctx(), etiquette(), extensionId));
    await expect(transaction(pool, (c) => changerNom(c, ctx(), n.id, 'renouveler'))).rejects.toMatchObject({
      code: 'TRANSITION_FORBIDDEN',
      statut: 409,
    });
    const r = await pool.query<{ etat: string }>('SELECT etat FROM noms WHERE id = $1', [n.id]);
    expect(r.rows[0]?.etat).toBe('RESERVE');
  });

  it('CLU-02 : hors de la région d’écriture, la BASE refuse toute écriture du registre (copie en lecture)', async () => {
    const e = etiquette();
    // La région locale est un réglage de session : une copie régionale est exactement cela.
    const c = await pool.connect();
    try {
      await c.query("SET souverain.region = 'fille-1'");
      await expect(
        c.query('INSERT INTO noms (etiquette, extension_id) VALUES ($1, $2)', [e, extensionId]),
      ).rejects.toMatchObject({ code: '25006' });
      // La lecture, elle, reste possible : c'est une copie.
      const lu = await c.query('SELECT count(*)::int AS n FROM noms');
      expect((lu.rows[0] as { n: number }).n).toBeGreaterThan(0);
    } finally {
      await c.query("SET souverain.region = 'mere'").catch(() => undefined);
      c.release();
    }
    // Et dans la région mère, la même écriture passe.
    const n: Nom = await transaction(pool, (x) => reserver(x, ctx(), e, extensionId));
    expect(n.etat).toBe('RESERVE');
  });
});
