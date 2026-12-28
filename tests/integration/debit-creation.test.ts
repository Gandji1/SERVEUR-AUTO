/**
 * T2-12 — PRF-04 : la capacité montante MESURÉE est prise en compte à la création d'une application
 * (`demanderCreation`, vraie base, migration 0050). Le plafond `limits.bandwidthMbps` (E-35) s'ajoute à ceux des
 * applications déjà déclarées dans la région ; la somme tient dans la capacité restante après perte de la plus
 * grande liaison (contracts/src/montant.ts). Sans mesure : refus (lecture protectrice, décision MOA à ratifier).
 * Capacité de référence, posée en dur : deux liaisons de 940 Mbit/s → 940 Mbit/s après perte d'une liaison.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demanderCreation, type Moteur } from '../../apps/api/src/domaine/applications.js';
import { enregistrerMesures } from '../../apps/api/src/domaine/mesures-montantes.js';
import { creerOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import type { Manifeste } from '../../contracts/src/manifeste.js';
import { baseDeTest } from './base.js';

const REG = 'registre-debit.interne:5000';
const sfx = randomBytes(3).toString('hex');
const x = () => ({ auteur: 'essai:debit', correlation: randomBytes(8).toString('hex') });
let pool: Awaited<ReturnType<typeof baseDeTest>>['pool'];
let fermer: () => Promise<void>;
let org = '';
const extension = `dbt${sfx}`;
// APP-03 : le manifeste porte l'identifiant de l'organisation créatrice, et l'image est dans son dépôt.
const identifiantOrg = `org-debit-${sfx}`;
let n = 0;

const moteur = (): Pick<Moteur, 'quotas' | 'registreInterne'> => ({
  registreInterne: REG,
  quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
});
const iperf = (mbps: number): unknown => ({ end: { sum_received: { bits_per_second: mbps * 1e6 } } });
const mesurer = (region: string, liaison: string, mbps: number): Promise<number> =>
  transaction(pool, (c) => enregistrerMesures(c, region, liaison, [iperf(mbps)]));
const manifeste = (region: string, bandwidthMbps?: number): Manifeste => {
  const nom = `d${sfx}${String(++n)}`;
  return {
    apiVersion: 'souverain/v1',
    kind: 'Application',
    metadata: { name: nom, organization: identifiantOrg },
    spec: {
      domain: `${nom}.${extension}`,
      template: 'web',
      class: 'bronze',
      region,
      source: { image: `${REG}/${identifiantOrg}/essai@sha256:${'a'.repeat(64)}` },
      port: 8080,
      resources: { limits: { cpu: '100m', memory: '64Mi' } },
      health: { readiness: '/ok', liveness: '/ok' },
      ...(bandwidthMbps !== undefined ? { limits: { bandwidthMbps } } : {}),
    },
  } as unknown as Manifeste;
};
const creer = (m: Manifeste) => transaction(pool, (c) => demanderCreation(c, x(), moteur(), org, m));
const nbApplications = async (region: string): Promise<number> =>
  Number(
    (
      await pool.query<{ n: string }>(
        "SELECT count(*) AS n FROM applications WHERE manifeste->'spec'->>'region' = $1",
        [region],
      )
    ).rows[0]?.n,
  );
const refus = async (m: Manifeste): Promise<{ code: string; statut: number }> => {
  const e = await creer(m).then(
    () => undefined,
    (r: unknown) => r as { code: string; statut: number },
  );
  if (e === undefined) throw new Error('création acceptée alors qu’un refus était attendu');
  return { code: e.code, statut: e.statut };
};

beforeAll(async () => {
  const b = await baseDeTest();
  pool = b.pool;
  fermer = b.fermer;
  org = await transaction(pool, (c) => creerOrganisation(c, x(), identifiantOrg, 'org debit'));
  await transaction(pool, async (c) => {
    const ident = `essai-${sfx}`;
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
    const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
      extension,
      uid,
    ]);
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: e.rows[0]?.id ?? '',
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: ident,
    });
  });
}, 120_000);
afterAll(async () => {
  await fermer();
});

describe('PRF-04 — la capacité montante mesurée est prise en compte à la création', () => {
  it('PRF-04 : un plafond au-delà de la capacité restante après perte est refusé (422 UPLINK_CAPACITY_EXCEEDED), rien n’est créé', async () => {
    const region = `r-refus-${sfx}`;
    await mesurer(region, 'lien-a', 940);
    await mesurer(region, 'lien-b', 940);
    expect(await refus(manifeste(region, 941))).toEqual({ code: 'UPLINK_CAPACITY_EXCEEDED', statut: 422 });
    expect(await nbApplications(region)).toBe(0);
  });

  it('PRF-04 : un plafond en deçà (et à la borne) est accepté, puis la somme des plafonds est jugée', async () => {
    const region = `r-accepte-${sfx}`;
    await mesurer(region, 'lien-a', 940);
    await mesurer(region, 'lien-b', 940);
    await creer(manifeste(region, 500));
    await creer(manifeste(region, 440)); // 500 + 440 = 940 : borne incluse
    expect(await nbApplications(region)).toBe(2);
    expect(await refus(manifeste(region, 1))).toEqual({ code: 'UPLINK_CAPACITY_EXCEEDED', statut: 422 });
    expect(await nbApplications(region)).toBe(2);
  });

  it('PRF-04 : la capacité est celle de la région de l’application, pas celle d’une autre région', async () => {
    const region = `r-autre-${sfx}`;
    await mesurer(region, 'lien-a', 100);
    await mesurer(region, 'lien-b', 100);
    expect(await refus(manifeste(region, 101))).toEqual({ code: 'UPLINK_CAPACITY_EXCEEDED', statut: 422 });
    await creer(manifeste(region, 100));
  });

  it('PRF-04 : une seule liaison mesurée ne laisse rien après perte (E-35 : deux liaisons) : refus', async () => {
    const region = `r-une-${sfx}`;
    await mesurer(region, 'lien-a', 940);
    expect(await refus(manifeste(region, 1))).toEqual({ code: 'UPLINK_CAPACITY_EXCEEDED', statut: 422 });
  });

  it('PRF-04 : sans mesure, un plafond déclaré est refusé (422 UPLINK_CAPACITY_UNMEASURED) ; sans plafond, rien n’est évalué', async () => {
    const region = `r-vide-${sfx}`;
    expect(await refus(manifeste(region, 10))).toEqual({ code: 'UPLINK_CAPACITY_UNMEASURED', statut: 422 });
    expect(await nbApplications(region)).toBe(0);
    await creer(manifeste(region));
    expect(await nbApplications(region)).toBe(1);
  });
});

describe('PRF-04 — deux créations simultanées ne se partagent pas deux fois la même capacité (verrou de région)', () => {
  /**
   * Transactions en READ COMMITTED, sur deux connexions : sans exclusion explicite, B ne voit pas la création non
   * validée de A et l'admet (la capacité est partagée deux fois). L'isolation SERIALIZABLE de `transaction` ramènerait
   * ce cas à un échec de sérialisation rejoué : ce test juge donc le verrou consultatif lui-même (pas l'isolation).
   */
  it('PRF-04 : B, lancée pendant que A n’a pas validé, attend A puis est refusée (une seule création tient dans la capacité mesurée)', async () => {
    const region = `r-concurrent-${sfx}`;
    await mesurer(region, 'lien-a', 940);
    await mesurer(region, 'lien-b', 940);
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query('BEGIN');
      await b.query('BEGIN');
      // A : 500 Mbit/s sur 940, créé mais NON validé.
      await demanderCreation(a, x(), moteur(), org, manifeste(region, 500));
      // B : 500 Mbit/s aussi ; 500 + 500 > 940 : ne doit pas passer. Lancée sans attendre A.
      let fini = false;
      const resultatB = demanderCreation(b, x(), moteur(), org, manifeste(region, 500)).then(
        () => {
          fini = true;
          return undefined;
        },
        (e: unknown) => {
          fini = true;
          return e as { code: string; statut: number };
        },
      );
      // Avec le verrou de région, B reste bloquée tant que A n'a pas validé ; sans lui, elle aboutirait ici.
      await new Promise((r) => setTimeout(r, 1000));
      expect(fini, 'B ne doit pas aboutir tant que A n’a pas validé').toBe(false);
      await a.query('COMMIT');
      const e = await resultatB;
      expect(e).toMatchObject({ code: 'UPLINK_CAPACITY_EXCEEDED', statut: 422 });
      await b.query('ROLLBACK');
      expect(await nbApplications(region)).toBe(1);
    } finally {
      await a.query('ROLLBACK').catch(() => undefined);
      await b.query('ROLLBACK').catch(() => undefined);
      a.release();
      b.release();
    }
  }, 30_000);
});
