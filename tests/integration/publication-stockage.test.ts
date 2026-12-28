/**
 * T2-08 / DAT-12, INV-04 — PUBLICATION des objets médias confirmés : la clé servie porte toujours l'objet de la
 * DERNIÈRE réservation confirmée, même quand deux promotions de la même clé se chevauchent (écriture en retard),
 * quand le processus s'arrête entre la confirmation et la copie, ou quand une purge passe pendant une promotion.
 * Exécuté sur le registre PostgreSQL RÉEL (verrou consultatif par clé, migration 0048) ET sur le registre en
 * mémoire de tests/contracts/registre-memoire.ts (même contrat), avec des dépôts d'objets en mémoire.
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RegistreUsagePg, type RegistreUsage } from '../../apps/api/src/donnees/usage-stockage.js';
import {
  cleQuarantaineDe,
  clePublicationDe,
  demanderEnvoi,
  promouvoir,
  purgerReservationsAbandonnees,
  reconcilierPublications,
  tourPurgeReservations,
  type DepotQuarantaine,
} from '../../apps/api/src/domaine/envoi-presigne.js';
import { registreMemoire } from '../contracts/registre-memoire.js';
import { baseDeTest } from './base.js';

type Depot = DepotQuarantaine & {
  m: Map<string, Uint8Array>;
  /** Appelé avant chaque dépôt : peut suspendre (PUT bloquable) ou lever (arrêt simulé du processus). */
  avantDeposer?: ((cle: string, octets: Uint8Array) => Promise<void>) | undefined;
  /** Appelé avant chaque suppression : peut lever (panne du dépôt). */
  avantSupprimer?: ((cle: string) => Promise<void>) | undefined;
};
const depot = (): Depot => {
  const m = new Map<string, Uint8Array>();
  const d: Depot = {
    m,
    deposer: async (c, o) => {
      await d.avantDeposer?.(c, o);
      m.set(c, o);
    },
    lire: (c) => Promise.resolve(m.get(c) ?? null),
    taille: (c) => Promise.resolve(m.get(c)?.length ?? null),
    supprimer: async (c) => {
      await d.avantSupprimer?.(c);
      m.delete(c);
    },
  };
  return d;
};
const PNG = (n: number, remplissage = 0): Uint8Array => {
  const o = new Uint8Array(n).fill(remplissage);
  o.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return o;
};
const sain = { analyser: () => Promise.resolve({ etat: 'sain' as const }) };
const acces = {
  base: 'http://127.0.0.1:1',
  region: 'souverain',
  compartimentQuarantaine: 'q-x',
  cleQuarantaine: { id: 'GK1', secret: 's'.repeat(64) },
};
const attendre = async (condition: () => boolean | Promise<boolean>, ms = 5000): Promise<void> => {
  const fin = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > fin) throw new Error('condition jamais atteinte');
    await new Promise((ok) => setTimeout(ok, 10));
  }
};
const pause = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
/** Réservation dont une surcharge remplace une méthode du registre (les autres délèguent). */
const enrober = (r: RegistreUsage, s: Partial<RegistreUsage>): RegistreUsage => ({
  reserver: (...a) => r.reserver(...a),
  lire: (...a) => r.lire(...a),
  lireConfirmee: (...a) => r.lireConfirmee(...a),
  confirmer: (...a) => r.confirmer(...a),
  lierUpload: (...a) => r.lierUpload(...a),
  liberer: (...a) => r.liberer(...a),
  purgerExpirees: (...a) => r.purgerExpirees(...a),
  publierSousVerrou: (...a) => r.publierSousVerrou(...a),
  marquerPubliee: (...a) => r.marquerPubliee(...a),
  publicationsEnAttente: (...a) => r.publicationsEnAttente(...a),
  signalerEchecPublication: (...a) => r.signalerEchecPublication(...a),
  autrePublicationEnCours: (...a) => r.autrePublicationEnCours(...a),
  ...s,
});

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

const locatairePg = async (): Promise<string> => {
  n++;
  const c = await proprietaire.connect();
  try {
    await c.query('BEGIN');
    const r = await c.query<{ id: string }>(
      "INSERT INTO organisations (identifiant, nom) VALUES ($1, 'Essai publication') RETURNING id",
      [`publication-${String(n)}`],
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

interface Banc {
  readonly registre: RegistreUsage;
  locataire(): Promise<string>;
  usage(t: string): Promise<number>;
}
const bancs: [string, () => Banc][] = [
  [
    'PostgreSQL réel',
    () => {
      const registre = new RegistreUsagePg(pool);
      return {
        registre,
        locataire: locatairePg,
        usage: async (t) =>
          Number(
            (
              await proprietaire.query<{ octets: string }>(
                'SELECT octets FROM usage_locataire WHERE organisation_id = $1',
                [t],
              )
            ).rows[0]?.octets ?? 0,
          ),
      };
    },
  ],
  [
    'registre en mémoire',
    () => {
      const registre = registreMemoire();
      return {
        registre,
        locataire: () => Promise.resolve(`t${String(++n)}`),
        usage: (t) =>
          Promise.resolve(
            [...registre.lignes.values()]
              .filter((l) => l.locataire === t && l.etat !== 'LIBEREE')
              .reduce((a, l) => a + l.octets, 0),
          ),
      };
    },
  ],
];

describe.each(bancs)('DAT-12, INV-04 — publication des objets confirmés (%s)', (_nom, faire) => {
  const envoi = async (registre: RegistreUsage, t: string, cle: string, taille: number, o: object = {}) => {
    const e = await demanderEnvoi({
      registre,
      acces,
      locataire: t,
      application: 'app',
      cle,
      typeDeclare: 'image/png',
      taille,
      fichierOctets: 1_000_000,
      plafonds: { application: 1_000_000, locataire: 1_000_000 },
      ...o,
    });
    if ('refus' in e) throw new Error(JSON.stringify(e));
    return e;
  };
  const promo = (registre: RegistreUsage, t: string, reservation: string, q: DepotQuarantaine, s: DepotQuarantaine) =>
    promouvoir({
      registre,
      quarantaine: q,
      servi: s,
      analyseur: sain,
      locataire: t,
      application: 'app',
      reservation,
      fichierOctets: 1_000_000,
    });
  /** Réservation de `cle` dont le dépôt (octets remplis de `rempli`) attend en quarantaine. */
  const preparer = async (b: Banc, t: string, q: Depot, cle: string, rempli: number, o: object = {}) => {
    const e = await envoi(b.registre, t, cle, 1000, o);
    q.m.set(e.cleQuarantaine, PNG(1000, rempli));
    return e;
  };
  const loin = (): Date => new Date(Date.now() + 600_000);
  const arret =
    (cle: string): Depot['avantDeposer'] =>
    (c) =>
      c === cle ? Promise.reject(new Error('processus arrêté')) : Promise.resolve();

  it('INV-04 / DAT-12 : deux promotions de la même clé qui se chevauchent — le PUT en retard de B ne remplace jamais C, confirmée plus tard : l’objet servi est celui de la dernière confirmée', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const rb = await preparer(b, t, q, 'm/k.png', 2);
    const rc = await preparer(b, t, q, 'm/k.png', 3);
    // Le PUT de B vers la clé servie est suspendu (dépôt servi à PUT bloquable).
    let liberer: () => void = () => undefined;
    const porte = new Promise<void>((ok) => (liberer = ok));
    let bAtteint = false;
    s.avantDeposer = async (cle, octets) => {
      if (cle === 'm/k.png' && octets[9] === 2) {
        bAtteint = true;
        await porte;
      }
    };
    const pb = promo(b.registre, t, rb.reservation, q, s);
    await attendre(() => bAtteint);
    expect((await b.registre.lire(rb.reservation))?.etat, 'B doit avoir confirmé avant son PUT').toBe('CONFIRMEE');
    // Pendant ce PUT, C promeut la même clé : C confirme, B passe LIBEREE, C publie.
    let cTermine = false;
    const pc = promo(b.registre, t, rc.reservation, q, s).then((r) => {
      cTermine = true;
      return r;
    });
    await attendre(async () => (await b.registre.lire(rb.reservation))?.etat === 'LIBEREE');
    await pause(150);
    expect(cTermine, 'C n’a pas attendu la publication de B sur la même clé').toBe(false);
    liberer();
    expect(await pb).toEqual({ type: 'image/png', chiffre: false });
    expect(await pc).toEqual({ type: 'image/png', chiffre: false });
    expect(s.m.get('m/k.png')?.[9], 'C acquittée mais la clé servie porte B (écriture confirmée perdue)').toBe(3);
    expect((await b.registre.lireConfirmee(t, 'app', 'm/k.png'))?.id).toBe(rc.reservation);
    expect([...s.m.keys()], 'publication laissée dans la zone servie').toEqual(['m/k.png']);
    expect(q.m.size).toBe(0);
    expect(await b.usage(t)).toBe(1000);
  });

  it('INV-04 : la publication de B qui ne passe qu’APRÈS la confirmation et la publication de C ne l’écrase pas (publier vérifie la dernière confirmée) et efface sa publication périmée', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const rb = await preparer(b, t, q, 'm/k.png', 2);
    const rc = await preparer(b, t, q, 'm/k.png', 3);
    let liberer: () => void = () => undefined;
    const porte = new Promise<void>((ok) => (liberer = ok));
    let enAttente = false;
    const registreB = enrober(b.registre, {
      publierSousVerrou: async (...a) => {
        enAttente = true;
        await porte; // B a confirmé ; sa publication n'a pas encore pris le verrou
        return b.registre.publierSousVerrou(...a);
      },
    });
    const pb = promo(registreB, t, rb.reservation, q, s);
    await attendre(() => enAttente);
    expect(await promo(b.registre, t, rc.reservation, q, s)).toEqual({ type: 'image/png', chiffre: false });
    expect(s.m.get('m/k.png')?.[9]).toBe(3);
    liberer();
    await pb;
    expect(s.m.get('m/k.png')?.[9], 'la publication périmée de B a écrasé C').toBe(3);
    expect([...s.m.keys()], 'publication périmée de B non effacée').toEqual(['m/k.png']);
  });

  it('INV-07 / DAT-12 : arrêt entre la confirmation et la copie — la clé servie est absente ; le rejeu de la promotion (réservation CONFIRMEE) achève la publication depuis l’objet déjà contrôlé', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const r = await preparer(b, t, q, 'm/k.png', 4);
    s.avantDeposer = arret('m/k.png');
    await expect(promo(b.registre, t, r.reservation, q, s)).rejects.toThrow('processus arrêté');
    expect((await b.registre.lire(r.reservation))?.etat).toBe('CONFIRMEE');
    expect(s.m.has('m/k.png'), 'l’objet est servi sans copie').toBe(false);
    expect(s.m.has(clePublicationDe(r.reservation))).toBe(true);
    s.avantDeposer = undefined;
    q.m.set(r.cleQuarantaine, PNG(1000, 9)); // dépôt rejoué en quarantaine : ignoré
    expect(await promo(b.registre, t, r.reservation, q, s)).toEqual({ type: 'image/png', chiffre: false });
    expect(s.m.get('m/k.png')?.[9], 'le rejeu n’a pas achevé la publication (ou a servi le dépôt rejoué)').toBe(4);
    expect([...s.m.keys()]).toEqual(['m/k.png']);
    expect(q.m.size).toBe(0);
    expect(await b.registre.publicationsEnAttente(loin())).toEqual([]);
    expect(await b.usage(t)).toBe(1000);
  });

  it('DAT-12 : une purge démarrée pendant une promotion efface la publication `_publication/<id>` de la réservation abandonnée, sans toucher à la clé servie', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const t0 = new Date('2026-12-14T10:00:00Z');
    const a = await preparer(b, t, q, 'm/k.png', 1);
    await promo(b.registre, t, a.reservation, q, s);
    const x = await preparer(b, t, q, 'm/k.png', 2, { maintenant: t0, echeanceMs: 1000 });
    // Publication écrite par une promotion interrompue avant sa confirmation.
    s.m.set(clePublicationDe(x.reservation), PNG(1000, 2));
    const p = await purgerReservationsAbandonnees(
      b.registre,
      () => q,
      new Date(t0.getTime() + 5000),
      undefined,
      () => s,
    );
    expect(p.map((y) => y.reservation)).toEqual([x.reservation]);
    expect(s.m.has(clePublicationDe(x.reservation)), 'publication orpheline non effacée par la purge').toBe(false);
    expect(q.m.has(cleQuarantaineDe(x.reservation))).toBe(false);
    expect(s.m.get('m/k.png')?.[9]).toBe(1);
    expect(await b.usage(t)).toBe(1000);
  });

  it('INV-04 : une promotion qui PERD la confirmation contre une promotion concurrente interrompue de la MÊME réservation achève elle-même la publication', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const r = await preparer(b, t, q, 'm/k.png', 5);
    // La promotion concurrente confirme la réservation puis s'arrête avant de publier : la nôtre perd `confirmer`.
    const perdante = enrober(b.registre, {
      confirmer: async (...a) => {
        await b.registre.confirmer(...a);
        return false;
      },
    });
    expect(await promo(perdante, t, r.reservation, q, s)).toEqual({ type: 'image/png', chiffre: false });
    expect(s.m.get('m/k.png')?.[9], 'la perdante n’a pas achevé la publication de la concurrente').toBe(5);
    expect([...s.m.keys()]).toEqual(['m/k.png']);
    expect(q.m.size).toBe(0);
    expect((await b.registre.lire(r.reservation))?.etat).toBe('CONFIRMEE');
    expect(await b.usage(t)).toBe(1000);
  });

  it('DAT-12 : promotion d’une réservation LIBEREE (purgée) — refus, quarantaine ET publication effacées', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const t0 = new Date('2026-12-14T10:00:00Z');
    const x = await preparer(b, t, q, 'm/k.png', 2, { maintenant: t0, echeanceMs: 1000 });
    // La purge ferme la réservation sans avoir vu la publication (écrite juste après) : orphelin à effacer au rejeu.
    await purgerReservationsAbandonnees(b.registre, () => q, new Date(t0.getTime() + 5000));
    s.m.set(clePublicationDe(x.reservation), PNG(1000, 2));
    q.m.set(x.cleQuarantaine, PNG(1000, 2));
    expect(await promo(b.registre, t, x.reservation, q, s)).toMatchObject({ refus: { code: 'RESERVATION_CLOSE' } });
    expect(s.m.size, 'publication d’une réservation LIBEREE non effacée').toBe(0);
    expect(q.m.size).toBe(0);
    expect(await b.usage(t)).toBe(0);
  });

  it('INV-04 / DAT-12 : RÉCONCILIATION — après un arrêt entre confirmation et copie, un tour de purge (après le délai de grâce) rend l’objet servi sans aucun rejeu client', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const r = await preparer(b, t, q, 'm/k.png', 6);
    s.avantDeposer = arret('m/k.png');
    await expect(promo(b.registre, t, r.reservation, q, s)).rejects.toThrow('processus arrêté');
    s.avantDeposer = undefined;
    const alertes: string[] = [];
    // Dans le délai de grâce : une promotion peut encore être en cours, on ne la dispute pas.
    expect(
      await tourPurgeReservations(
        b.registre,
        () => q,
        () => new Date(),
        (m) => alertes.push(m),
        () => s,
      ),
    ).toBe(0);
    expect(s.m.has('m/k.png')).toBe(false);
    // Après le délai de grâce : le tour de purge achève la publication.
    expect(
      await tourPurgeReservations(
        b.registre,
        () => q,
        loin,
        (m) => alertes.push(m),
        () => s,
      ),
    ).toBe(0);
    expect(s.m.get('m/k.png')?.[9], 'la réconciliation n’a pas rendu l’objet servi').toBe(6);
    expect([...s.m.keys()]).toEqual(['m/k.png']);
    expect(q.m.size).toBe(0);
    expect(alertes).toContain('stockage : publications achevées par la réconciliation');
    expect(await b.registre.publicationsEnAttente(loin())).toEqual([]);
    expect(await b.usage(t)).toBe(1000);
    // Idempotent : un second tour ne change rien.
    expect(
      await reconcilierPublications(
        b.registre,
        () => q,
        () => s,
        loin(),
      ),
    ).toEqual({ achevees: 0, echecs: 0 });
    expect(s.m.get('m/k.png')?.[9]).toBe(6);
  });

  it('INV-04 / DAT-12 : RÉCONCILIATION — la clé servie ANCIENNE est remplacée par l’objet confirmé ; la publication orpheline d’une réservation LIBEREE est nettoyée sans toucher la clé servie', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const a = await preparer(b, t, q, 'm/k.png', 1);
    await promo(b.registre, t, a.reservation, q, s);
    // B : confirmée puis arrêt avant la copie (la clé servie porte encore A).
    const rb = await preparer(b, t, q, 'm/k.png', 2);
    s.avantDeposer = arret('m/k.png');
    await expect(promo(b.registre, t, rb.reservation, q, s)).rejects.toThrow('processus arrêté');
    expect(s.m.get('m/k.png')?.[9]).toBe(1);
    // C : confirmée et publiée normalement ; B devient LIBEREE avec sa publication orpheline.
    s.avantDeposer = undefined;
    const rc = await preparer(b, t, q, 'm/k.png', 3);
    await promo(b.registre, t, rc.reservation, q, s);
    expect((await b.registre.lire(rb.reservation))?.etat).toBe('LIBEREE');
    expect(s.m.has(clePublicationDe(rb.reservation)), 'publication orpheline attendue pour l’essai').toBe(true);
    await tourPurgeReservations(
      b.registre,
      () => q,
      loin,
      () => undefined,
      () => s,
    );
    expect(s.m.has(clePublicationDe(rb.reservation)), 'publication orpheline non nettoyée').toBe(false);
    expect(s.m.get('m/k.png')?.[9], 'la réconciliation a écrasé la dernière confirmée').toBe(3);
    expect([...s.m.keys()]).toEqual(['m/k.png']);
    // Cas « clé servie ancienne » : D confirmée, arrêt avant la copie, rien ne la remplace.
    const rd = await preparer(b, t, q, 'm/k.png', 4);
    s.avantDeposer = arret('m/k.png');
    await expect(promo(b.registre, t, rd.reservation, q, s)).rejects.toThrow('processus arrêté');
    s.avantDeposer = undefined;
    expect(s.m.get('m/k.png')?.[9]).toBe(3);
    await tourPurgeReservations(
      b.registre,
      () => q,
      loin,
      () => undefined,
      () => s,
    );
    expect(s.m.get('m/k.png')?.[9], 'la clé servie est restée ancienne').toBe(4);
    expect([...s.m.keys()]).toEqual(['m/k.png']);
    expect(await b.usage(t)).toBe(1000);
  });

  it('DAT-12 : une panne du dépôt de QUARANTAINE n’empêche pas l’achèvement — rejeu et réconciliation servent l’objet ; la ligne reste à achever tant que la quarantaine n’est pas effacée', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const r = await preparer(b, t, q, 'm/k.png', 7);
    s.avantDeposer = arret('m/k.png');
    await expect(promo(b.registre, t, r.reservation, q, s)).rejects.toThrow('processus arrêté');
    s.avantDeposer = undefined;
    q.avantSupprimer = () => Promise.reject(new Error('quarantaine hors service'));
    // Rejeu avec quarantaine en panne : l'appel échoue, mais la clé servie est déjà à jour.
    await expect(promo(b.registre, t, r.reservation, q, s)).rejects.toThrow('quarantaine hors service');
    expect(s.m.get('m/k.png')?.[9], 'la panne de la quarantaine a retardé la publication').toBe(7);
    expect(s.m.has(clePublicationDe(r.reservation))).toBe(false);
    expect(await b.registre.publicationsEnAttente(loin())).toHaveLength(1);
    // Réconciliation avec la quarantaine encore en panne : la ligne reste en attente, sans lever.
    expect(
      await reconcilierPublications(
        b.registre,
        () => q,
        () => s,
        loin(),
      ),
    ).toEqual({ achevees: 0, echecs: 1 });
    q.avantSupprimer = undefined;
    expect(
      await reconcilierPublications(
        b.registre,
        () => q,
        () => s,
        loin(),
      ),
    ).toEqual({ achevees: 1, echecs: 0 });
    expect(q.m.size).toBe(0);
    expect(await b.registre.publicationsEnAttente(loin())).toEqual([]);
    expect(s.m.get('m/k.png')?.[9]).toBe(7);
  });

  it('DAT-12 : la réconciliation continue après un dépôt introuvable (application non provisionnée) — les autres réservations sont achevées', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const x = await preparer(b, t, q, 'm/x.png', 1, { application: 'app-inconnue' });
    const y = await preparer(b, t, q, 'm/y.png', 2);
    s.avantDeposer = (cle) => (cle.startsWith('m/') ? Promise.reject(new Error('arrêt')) : Promise.resolve());
    await expect(
      promouvoir({
        registre: b.registre,
        quarantaine: q,
        servi: s,
        analyseur: sain,
        locataire: t,
        application: 'app-inconnue',
        reservation: x.reservation,
        fichierOctets: 1_000_000,
      }),
    ).rejects.toThrow('arrêt');
    await expect(promo(b.registre, t, y.reservation, q, s)).rejects.toThrow('arrêt');
    s.avantDeposer = undefined;
    const bilan = await reconcilierPublications(
      b.registre,
      () => q,
      (r) => {
        if (r.application === 'app-inconnue') throw new Error('stockage des médias non provisionné');
        return s;
      },
      loin(),
    );
    expect(bilan).toEqual({ achevees: 1, echecs: 1 });
    expect(s.m.get('m/y.png')?.[9]).toBe(2);
  });
});
