/**
 * DAT-12 — la publication achevée (`marquerPubliee`) REMET À ZÉRO le compteur d'essais et le report : une ligne dont
 * l'achèvement a échoué plusieurs fois puis réussi ne garde ni « tentatives » ni « prochain essai » (sinon elle serait
 * classée parmi les lignes en échec permanent et son report persisterait). Exécuté sur le registre PostgreSQL RÉEL et
 * sur le registre en mémoire (même contrat). Le compteur n'est pas exposé par l'interface : il est lu à la source
 * (colonnes `tentatives_publication` et `prochain_essai_publication`, ou ligne du registre en mémoire).
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ESSAIS_SANS_REPORT, RegistreUsagePg, type RegistreUsage } from '../../apps/api/src/donnees/usage-stockage.js';
import { registreMemoire } from '../contracts/registre-memoire.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let n = 0;
beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
}, 120_000);
afterAll(async () => {
  await fermer();
});

interface Etat {
  readonly tentatives: number;
  readonly prochainEssai: Date | null;
}
interface Banc {
  readonly registre: RegistreUsage;
  locataire(): Promise<string>;
  etat(reservation: string): Promise<Etat>;
}

const locatairePg = async (): Promise<string> => {
  n++;
  const c = await proprietaire.connect();
  try {
    await c.query('BEGIN');
    const r = await c.query<{ id: string }>(
      "INSERT INTO organisations (identifiant, nom) VALUES ($1, 'Essai tentatives') RETURNING id",
      [`tentatives-${String(n)}`],
    );
    const id = r.rows[0]?.id ?? '';
    await c.query(
      "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('organisation', $1, 1, 'organisation.creee', '{}', 'essai')",
      [id],
    );
    await c.query('COMMIT');
    return id;
  } finally {
    c.release();
  }
};

const bancs: [string, () => Banc][] = [
  [
    'PostgreSQL réel',
    () => ({
      registre: new RegistreUsagePg(pool),
      locataire: locatairePg,
      etat: async (id) => {
        const r = await proprietaire.query<{ tentatives_publication: number; prochain_essai_publication: Date | null }>(
          'SELECT tentatives_publication, prochain_essai_publication FROM reservations_stockage WHERE id = $1',
          [id],
        );
        const l = r.rows[0];
        if (l === undefined) throw new Error('réservation introuvable');
        return { tentatives: l.tentatives_publication, prochainEssai: l.prochain_essai_publication };
      },
    }),
  ],
  [
    'registre en mémoire',
    () => {
      const registre = registreMemoire();
      return {
        registre,
        locataire: () => Promise.resolve(`t${String(++n)}`),
        etat: (id) => {
          const l = registre.lignes.get(id);
          if (l === undefined) throw new Error('réservation introuvable');
          return Promise.resolve({ tentatives: l.tentatives, prochainEssai: l.prochainEssai });
        },
      };
    },
  ],
];

const plafonds = { application: 10 ** 9, locataire: 10 ** 9 };

describe.each(bancs)('DAT-12 — marquerPubliee remet à zéro les essais de publication (%s)', (_nom, faire) => {
  it('DAT-12 : après des échecs d’achèvement espacés, « publiée » remet tentatives à 0, efface le report et sort la ligne de la file', async () => {
    const b = faire();
    const t = await b.locataire();
    const r = await b.registre.reserver(t, 'app', 'img/a.png', 1000, plafonds);
    if (!('reservation' in r)) throw new Error('réservation refusée');
    expect(await b.registre.confirmer(r.reservation, 1000)).toBe(true);
    const maintenant = new Date();
    // Au-delà des essais sans report : le compteur monte ET le prochain essai est reporté dans le futur.
    for (let i = 0; i < ESSAIS_SANS_REPORT + 2; i++)
      await b.registre.signalerEchecPublication(r.reservation, maintenant);
    const avant = await b.etat(r.reservation);
    expect(avant.tentatives).toBe(ESSAIS_SANS_REPORT + 2);
    expect(avant.prochainEssai?.getTime()).toBeGreaterThan(maintenant.getTime());

    await b.registre.marquerPubliee(r.reservation);

    expect(await b.etat(r.reservation)).toEqual({ tentatives: 0, prochainEssai: null });
    const loin = new Date(Date.now() + 365 * 86_400_000);
    const enAttente = await b.registre.publicationsEnAttente(loin, 10_000, loin);
    expect(enAttente.filter((x) => x.id === r.reservation)).toEqual([]);
  });
});
