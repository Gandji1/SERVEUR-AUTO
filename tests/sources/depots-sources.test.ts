/**
 * APP-03, APP-16, SEC-13 — registre du dépôt multipartie (PostgreSQL réel, stockage en mémoire) : demande, reprise, parts,
 * assemblage, vérification en flux, refus rejoués, quota de disque de l'organisation, isolation entre organisations.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnalyseurFlux } from '../../apps/api/src/domaine/analyse-flux.js';
import {
  abandonnerDepotSources,
  declarerParts,
  demanderDepotSources,
  finaliserDepotSources,
  lireDepotSources,
  purgerDepotsSources,
  taillePartNumero,
  urlsDeParts,
  verifierDepotSources,
  type PorteDepots,
} from '../../apps/api/src/domaine/depots-sources.js';
import { REGLAGES_DEPOT_DEFAUT } from '../../apps/api/src/domaine/limites-depot.js';
import { creerOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { baseDeTest } from '../integration/base.js';
import { page, tar, tgz, zip } from './outils-paquet.js';
import { StockageMemoire } from './outils-stockage.js';

const PART = 5 * 1024 * 1024;
const ctx = { auteur: 'essai:h44', correlation: 'c' };
const T0 = new Date('2026-12-29T10:00:00Z');
let b: Awaited<ReturnType<typeof baseDeTest>>;
let st: StockageMemoire;
let org = '';
let autre = '';
let infecte = false;
let indisponible = false;
const analyseur: AnalyseurFlux = {
  ouvrir: () => ({
    ecrire: () => Promise.resolve(),
    terminer: () =>
      Promise.resolve(
        indisponible
          ? { etat: 'indisponible' as const, raison: 'clamd arrêté' }
          : infecte
            ? { etat: 'infecte' as const, signature: 'Eicar-Test' }
            : { etat: 'sain' as const },
      ),
    annuler: () => undefined,
  }),
};
const porte = (): PorteDepots => ({
  stockage: st,
  reglages: { ...REGLAGES_DEPOT_DEFAUT, partOctets: PART },
  analyseur,
});

const nouvelleOrganisation = (): Promise<string> =>
  transaction(b.pool, (c) => {
    const id = `org-${randomBytes(4).toString('hex')}`;
    return creerOrganisation(c, ctx, id, id);
  });

beforeAll(async () => {
  b = await baseDeTest();
  org = await nouvelleOrganisation();
  autre = await nouvelleOrganisation();
}, 120_000);
afterAll(async () => {
  await b.fermer();
});

/** Un paquet d'environ 11 Mio (3 parts de 5 Mio) : contenu aléatoire, donc incompressible. */
const paquet = (graine = randomBytes(8).toString('hex')): Buffer =>
  tgz(
    tar([
      { nom: 'Dockerfile', donnees: Buffer.from(`FROM scratch\n# ${graine}\n`) },
      { nom: 'data.bin', donnees: randomBytes(11 * 1024 * 1024) },
    ]),
  );
const sha = (x: Buffer): string => createHash('sha256').update(x).digest('hex');
const demande = (x: Buffer, o: Record<string, unknown> = {}) => ({
  organisationId: org,
  nature: 'code' as const,
  format: 'tar.gz' as const,
  sha256: sha(x),
  taille: x.length,
  maintenant: T0,
  quotaOctets: 2 ** 40,
  ...o,
});
const demander = (x: Buffer, o: Record<string, unknown> = {}) =>
  transaction(b.pool, (c) => demanderDepotSources(c, ctx, porte(), demande(x, o)));
const envoyerTout = async (id: string, x: Buffer): Promise<void> => {
  const l = (await b.pool.query<{ upload_id: string }>('SELECT upload_id FROM depots_sources WHERE id = $1', [id]))
    .rows[0];
  st.deposerTout(l?.upload_id ?? '', x, PART);
};
const code = async (f: () => Promise<unknown>): Promise<string> => {
  try {
    await f();
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};

describe('APP-03 — dépôt multipartie : parcours complet et reprise', () => {
  it('APP-03 : demande, envoi par parts, déclaration, assemblage, vérification en flux', async () => {
    st = new StockageMemoire();
    const x = paquet();
    const d = await demander(x);
    expect(d).toMatchObject({ etat: 'DEMANDE', partieOctets: PART, parties: Math.ceil(x.length / PART) });
    const urls = await urlsDeParts(b.pool, porte(), org, d.id, [1, 2, 3], T0);
    expect(urls.map((u) => u.taille)).toEqual([PART, PART, taillePartNumero(x.length, PART, d.parties, 3)]);
    await envoyerTout(d.id, x);
    const decl = await declarerParts(
      b.pool,
      porte(),
      ctx,
      org,
      d.id,
      Array.from({ length: d.parties }, (_, i) => ({
        numero: i + 1,
        taille: taillePartNumero(x.length, PART, d.parties, i + 1),
        sha256: sha(x.subarray(i * PART, (i + 1) * PART)),
      })),
    );
    expect(decl).toEqual({ declarees: d.parties, manquantes: [] });
    expect((await finaliserDepotSources(b.pool, porte(), ctx, org, d.id, T0)).etat).toBe('ENVOYE');
    const v = await verifierDepotSources(b.pool, porte(), ctx, org, d.id, T0);
    expect(v).toMatchObject({
      etat: 'VERIFIE',
      inventaire: { format: 'tar.gz', fichiers: 2, dockerfile: 'Dockerfile' },
    });
    // Rejouer chaque étape ne change rien (INV-07).
    expect((await finaliserDepotSources(b.pool, porte(), ctx, org, d.id, T0)).etat).toBe('VERIFIE');
    expect((await verifierDepotSources(b.pool, porte(), ctx, org, d.id, T0)).etat).toBe('VERIFIE');
    expect((await demander(x)).id).toBe(d.id);
  }, 60_000);

  it('APP-03 : une part manquante n’est jamais acceptée ; la reprise n’envoie que les parts qui manquent', async () => {
    st = new StockageMemoire();
    const x = paquet();
    const d = await demander(x);
    const l = (await b.pool.query<{ upload_id: string }>('SELECT upload_id FROM depots_sources WHERE id = $1', [d.id]))
      .rows[0];
    const up = l?.upload_id ?? '';
    st.deposerPart(up, 1, x.subarray(0, PART));
    st.deposerPart(up, 3, x.subarray(2 * PART));
    expect((await lireDepotSources(b.pool, porte(), org, d.id, T0)).partiesDeposees).toEqual([1, 3]);
    await expect(finaliserDepotSources(b.pool, porte(), ctx, org, d.id, T0)).rejects.toMatchObject({
      code: 'PARTS_MISSING',
      message: expect.stringMatching(/manquantes : \[2\]/) as string,
    });
    expect(st.objets.size).toBe(0);
    // Même demande : même ligne, mêmes parts déjà là (REPRISE) ; on envoie la seule part manquante.
    const reprise = await demander(x);
    expect(reprise.id).toBe(d.id);
    st.deposerPart(up, 2, x.subarray(PART, 2 * PART));
    expect((await finaliserDepotSources(b.pool, porte(), ctx, org, d.id, T0)).etat).toBe('ENVOYE');
    expect(st.journal.filter((j) => j.startsWith('creer')).length).toBe(1);
  }, 60_000);

  it('APP-03 : une part de mauvaise taille est refusée à la déclaration et à l’assemblage', async () => {
    st = new StockageMemoire();
    const x = paquet();
    const d = await demander(x);
    const up =
      (await b.pool.query<{ upload_id: string }>('SELECT upload_id FROM depots_sources WHERE id = $1', [d.id])).rows[0]
        ?.upload_id ?? '';
    st.deposerPart(up, 1, x.subarray(0, PART - 1));
    await expect(declarerParts(b.pool, porte(), ctx, org, d.id, [{ numero: 1, taille: PART }])).rejects.toMatchObject({
      code: 'PART_SIZE_MISMATCH',
    });
    await expect(declarerParts(b.pool, porte(), ctx, org, d.id, [{ numero: 1, taille: 12 }])).rejects.toMatchObject({
      code: 'PART_SIZE_MISMATCH',
    });
    await expect(declarerParts(b.pool, porte(), ctx, org, d.id, [{ numero: 99, taille: PART }])).rejects.toMatchObject({
      code: 'SOURCE_INVALID',
    });
    st.deposerPart(up, 2, x.subarray(PART, 2 * PART));
    st.deposerPart(up, 3, x.subarray(2 * PART));
    await expect(finaliserDepotSources(b.pool, porte(), ctx, org, d.id, T0)).rejects.toMatchObject({
      code: 'PARTS_MISSING',
    });
  }, 60_000);
});

describe('APP-03, SEC-13 — vérification : somme, structure, antivirus', () => {
  it('APP-03 : une somme SHA-256 fausse est refusée (et rejouée à l’identique), la part en cause est nommée', async () => {
    st = new StockageMemoire();
    const x = paquet();
    const mauvais = Buffer.from(x);
    mauvais[PART + 10] = (mauvais[PART + 10] ?? 0) ^ 0xff; // un octet de la part 2
    const d = await demander(x);
    await envoyerTout(d.id, mauvais);
    await declarerParts(
      b.pool,
      porte(),
      ctx,
      org,
      d.id,
      Array.from({ length: d.parties }, (_, i) => ({
        numero: i + 1,
        taille: taillePartNumero(x.length, PART, d.parties, i + 1),
        sha256: sha(x.subarray(i * PART, (i + 1) * PART)),
      })),
    );
    await finaliserDepotSources(b.pool, porte(), ctx, org, d.id, T0);
    await expect(verifierDepotSources(b.pool, porte(), ctx, org, d.id, T0)).rejects.toMatchObject({
      code: 'CHECKSUM_MISMATCH',
    });
    const l = await lireDepotSources(b.pool, porte(), org, d.id, T0);
    expect(l).toMatchObject({ etat: 'REFUSE', refus: { code: 'CHECKSUM_MISMATCH', partie: 2 } });
    await expect(verifierDepotSources(b.pool, porte(), ctx, org, d.id, T0)).rejects.toMatchObject({
      code: 'CHECKSUM_MISMATCH',
    });
    expect(st.objets.size).toBe(0);
  }, 60_000);

  it('APP-03 : somme totale fausse sans somme par part : refusée aussi', async () => {
    st = new StockageMemoire();
    const x = paquet();
    const mauvais = Buffer.from(x);
    mauvais[7] = (mauvais[7] ?? 0) ^ 1;
    const d = await demander(x);
    await envoyerTout(d.id, mauvais);
    await finaliserDepotSources(b.pool, porte(), ctx, org, d.id, T0);
    await expect(verifierDepotSources(b.pool, porte(), ctx, org, d.id, T0)).rejects.toMatchObject({
      code: 'CHECKSUM_MISMATCH',
    });
  }, 60_000);

  it('APP-03 : un paquet piégé (zip-slip, lien) est refusé à la vérification, quel que soit le format', async () => {
    for (const [format, octets] of [
      ['zip', zip([{ nom: '../evade', donnees: page }])],
      ['tar', tar([{ nom: 'lien', type: '2', lien: '/etc/passwd' }])],
      ['tar.gz', tgz(tar([{ nom: '/abs', donnees: page }]))],
    ] as const) {
      st = new StockageMemoire();
      const x = Buffer.concat([octets, Buffer.alloc(0)]);
      const d = await transaction(b.pool, (c) =>
        demanderDepotSources(
          c,
          ctx,
          { ...porte(), reglages: { ...porte().reglages, partOctets: PART } },
          demande(x, { format }),
        ),
      );
      await envoyerTout(d.id, x);
      await finaliserDepotSources(b.pool, porte(), ctx, org, d.id, T0);
      await expect(verifierDepotSources(b.pool, porte(), ctx, org, d.id, T0), format).rejects.toMatchObject({
        code: 'ARCHIVE_INVALID',
      });
    }
  }, 60_000);

  it('SEC-13 : antivirus — infecté refusé et consigné ; indisponible : 503 sans rien consigner, puis reprise', async () => {
    st = new StockageMemoire();
    const x = paquet();
    const d = await demander(x);
    await envoyerTout(d.id, x);
    await finaliserDepotSources(b.pool, porte(), ctx, org, d.id, T0);
    indisponible = true;
    await expect(verifierDepotSources(b.pool, porte(), ctx, org, d.id, T0)).rejects.toMatchObject({
      code: 'ANTIVIRUS_UNAVAILABLE',
      statut: 503,
    });
    expect((await lireDepotSources(b.pool, porte(), org, d.id, T0)).etat).toBe('ENVOYE');
    indisponible = false;
    infecte = true;
    await expect(verifierDepotSources(b.pool, porte(), ctx, org, d.id, T0)).rejects.toMatchObject({
      code: 'ARCHIVE_INFECTED',
    });
    expect((await lireDepotSources(b.pool, porte(), org, d.id, T0)).refus?.code).toBe('ARCHIVE_INFECTED');
    infecte = false;
    // Sans analyseur du tout : refus par défaut.
    const x2 = paquet();
    const d2 = await demander(x2);
    await envoyerTout(d2.id, x2);
    await finaliserDepotSources(b.pool, porte(), ctx, org, d2.id, T0);
    const sans: PorteDepots = { stockage: st, reglages: porte().reglages };
    await expect(verifierDepotSources(b.pool, sans, ctx, org, d2.id, T0)).rejects.toMatchObject({
      code: 'ANTIVIRUS_UNAVAILABLE',
    });
  }, 60_000);
});

describe('APP-16, APP-03 — quota de disque, limites, isolation', () => {
  it('APP-16 : le quota de disque de l’organisation est le garde-fou (413), pas une taille fixe', async () => {
    st = new StockageMemoire();
    const x = paquet();
    const quota = x.length * 2 + 100;
    const o = await nouvelleOrganisation();
    await demander(x, { quotaOctets: quota, organisationId: o });
    const y = paquet();
    await demander(y, { quotaOctets: quota, organisationId: o });
    const z = paquet();
    await expect(demander(z, { quotaOctets: quota, organisationId: o })).rejects.toMatchObject({
      code: 'ORGANIZATION_DISK_QUOTA',
      statut: 413,
    });
    // Un dépôt abandonné rend son espace.
    const l = (await b.pool.query<{ id: string }>('SELECT id FROM depots_sources WHERE sha256 = $1', [sha(x)])).rows[0];
    await abandonnerDepotSources(b.pool, porte(), ctx, o, l?.id ?? '', T0);
    await expect(demander(z, { quotaOctets: quota, organisationId: o })).resolves.toMatchObject({ etat: 'DEMANDE' });
  }, 60_000);

  it('APP-03 : plus de limite fonctionnelle de 256 Mio ; la limite de la plateforme reste réglable et jugée à la demande', async () => {
    st = new StockageMemoire();
    const sha256 = randomBytes(32).toString('hex');
    const gros = await demander(Buffer.alloc(1), {
      sha256,
      taille: 6 * 1024 * 1024 * 1024,
      organisationId: await nouvelleOrganisation(),
    });
    // 6 Gio acceptés (la limite fonctionnelle de 256 Mio n'existe plus) ; 5 Mio par part ici, 64 Mio par défaut.
    expect(gros).toMatchObject({ etat: 'DEMANDE', parties: 1229, partieOctets: 5 * 1024 * 1024 });
    await expect(
      demander(Buffer.alloc(1), { sha256: randomBytes(32).toString('hex'), taille: 21 * 1024 ** 3 }),
    ).rejects.toMatchObject({
      code: 'ARCHIVE_TOO_LARGE',
      statut: 413,
    });
    const petite: PorteDepots = {
      ...porte(),
      reglages: { ...porte().reglages, limites: { ...porte().reglages.limites, tailleMax: 1000 } },
    };
    await expect(
      transaction(b.pool, (c) =>
        demanderDepotSources(
          c,
          ctx,
          petite,
          demande(Buffer.alloc(1), { sha256: randomBytes(32).toString('hex'), taille: 1001 }),
        ),
      ),
    ).rejects.toMatchObject({ code: 'ARCHIVE_TOO_LARGE' });
  });

  it('APP-03 : format non admis, nature incohérente, organisation suspendue ou inconnue refusés', async () => {
    st = new StockageMemoire();
    const x = paquet();
    expect(await code(() => demander(x, { format: 'sql' }))).toBe('SOURCE_FORMAT_INVALID');
    expect(await code(() => demander(x, { sha256: 'xyz' }))).toBe('SOURCE_INVALID');
    expect(await code(() => demander(x, { organisationId: '00000000-0000-7000-8000-000000000000' }))).toBe(
      'ORGANIZATION_SUSPENDED',
    );
    expect(await code(() => demander(x, { limites: { totalMax: -1 } }))).toBe('LIMITS_INVALID');
    expect(await code(() => demander(x, { limites: { totalMax: 1e15 } }))).toBe('LIMITS_ABOVE_PLATFORM');
  });

  it('APP-03 : un dépôt d’une autre organisation est introuvable (404), jamais révélé', async () => {
    st = new StockageMemoire();
    const x = paquet();
    const d = await demander(x);
    for (const f of [
      () => lireDepotSources(b.pool, porte(), autre, d.id, T0),
      () => urlsDeParts(b.pool, porte(), autre, d.id, [1], T0),
      () => finaliserDepotSources(b.pool, porte(), ctx, autre, d.id, T0),
      () => verifierDepotSources(b.pool, porte(), ctx, autre, d.id, T0),
      () => abandonnerDepotSources(b.pool, porte(), ctx, autre, d.id, T0),
    ])
      expect(await code(f)).toBe('NOT_FOUND');
  });

  it('APP-03 : les URL de parts sont refusées une fois la demande échue ; la purge retire les dépôts échus', async () => {
    st = new StockageMemoire();
    const x = paquet();
    const d = await demander(x);
    const apres = new Date(T0.getTime() + 200 * 3_600_000);
    expect(await code(() => urlsDeParts(b.pool, porte(), org, d.id, [1], apres))).toBe('SOURCE_UPLOAD_EXPIRED');
    const n = await purgerDepotsSources(b.pool, porte(), org, apres);
    expect(n).toBeGreaterThanOrEqual(1);
    expect(await code(() => lireDepotSources(b.pool, porte(), org, d.id, apres))).toBe('NOT_FOUND');
  });
});
