/**
 * T2-08 / DAT-12, INV-04 — ROBUSTESSE de la publication des objets médias confirmés (réserves R1 à R4 de la
 * vérification indépendante) : verrou perdu (connexion coupée par la base, autre réplique), saturation du pool,
 * attente bornée avec erreur métier, réconciliation qui ne s'enlise pas, et portée exacte de l'exclusion
 * (locataire, application, clé) et de la lecture de la courante (après l'obtention du tour).
 * Exécuté sur le registre PostgreSQL RÉEL et sur le registre en mémoire (même contrat).
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RegistreUsagePg, type RegistreUsage } from '../../apps/api/src/donnees/usage-stockage.js';
import { PublicationOccupee } from '../../apps/api/src/domaine/file-par-cle.js';
import {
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
  avantDeposer?: ((cle: string, octets: Uint8Array) => Promise<void>) | undefined;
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
    supprimer: (c) => {
      m.delete(c);
      return Promise.resolve();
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
/** Un AUTRE processus : aucune exclusion locale (la courante est lue, puis le travail s'exécute sans attendre). */
const autreProcessus = (r: RegistreUsage): RegistreUsage =>
  enrober(r, {
    publierSousVerrou: async (l, a, c, travail) => {
      await travail(await r.lireConfirmee(l, a, c));
    },
  });
/** Dépôt servi dont le PUT de l'octet de remplissage `rempli` vers `cle` reste suspendu jusqu'à `liberer()`. */
const suspendre = (s: Depot, cle: string, rempli: number) => {
  let liberer: () => void = () => undefined;
  const porte = new Promise<void>((ok) => (liberer = ok));
  const etat = {
    atteint: false,
    liberer: () => {
      liberer();
    },
  };
  s.avantDeposer = async (c, o) => {
    if (c === cle && o[9] === rempli) {
      etat.atteint = true;
      await porte;
    }
  };
  return etat;
};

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
      "INSERT INTO organisations (identifiant, nom) VALUES ($1, 'Essai robustesse') RETURNING id",
      [`robustesse-${String(n)}`],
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
}
const bancs: [string, () => Banc][] = [
  ['PostgreSQL réel', () => ({ registre: new RegistreUsagePg(pool), locataire: locatairePg })],
  ['registre en mémoire', () => ({ registre: registreMemoire(), locataire: () => Promise.resolve(`t${String(++n)}`) })],
];

const envoi = async (registre: RegistreUsage, t: string, cle: string, o: object = {}) => {
  const e = await demanderEnvoi({
    registre,
    acces,
    locataire: t,
    application: 'app',
    cle,
    typeDeclare: 'image/png',
    taille: 1000,
    fichierOctets: 1_000_000,
    plafonds: { application: 10_000_000, locataire: 10_000_000 },
    ...o,
  });
  if ('refus' in e) throw new Error(JSON.stringify(e));
  return e;
};
const promo = (
  registre: RegistreUsage,
  t: string,
  reservation: string,
  q: DepotQuarantaine,
  s: DepotQuarantaine,
  o: object = {},
) =>
  promouvoir({
    registre,
    quarantaine: q,
    servi: s,
    analyseur: sain,
    locataire: t,
    application: 'app',
    reservation,
    fichierOctets: 1_000_000,
    ...o,
  });
const preparer = async (registre: RegistreUsage, t: string, q: Depot, cle: string, rempli: number, o: object = {}) => {
  const e = await envoi(registre, t, cle, o);
  q.m.set(e.cleQuarantaine, PNG(1000, rempli));
  return e;
};
const loin = (): Date => new Date(Date.now() + 600_000);
/** Réservations de CE locataire dont la publication reste à achever (la base est partagée entre les essais). */
const enAttente = async (registre: RegistreUsage, t: string) =>
  (await registre.publicationsEnAttente(loin(), 10_000)).filter((r) => r.locataire === t);

describe.each(bancs)('INV-04, DAT-12 — portée de l’exclusion et lecture de la courante (%s)', (_nom, faire) => {
  const ISOLEE =
    'une promotion d’un autre %s n’attend pas la publication suspendue (exclusion limitée à locataire + application + clé)';

  it(`INV-04 : ${ISOLEE.replace('%s', 'locataire')}`, async () => {
    const b = faire();
    const t1 = await b.locataire();
    const t2 = await b.locataire();
    const q = depot();
    const s = depot();
    const r1 = await preparer(b.registre, t1, q, 'm/k.png', 2);
    const r2 = await preparer(b.registre, t2, q, 'm/k.png', 3);
    const p1 = suspendre(s, 'm/k.png', 2);
    const pb = promo(b.registre, t1, r1.reservation, q, s);
    await attendre(() => p1.atteint);
    let fini = false;
    const pc = promo(b.registre, t2, r2.reservation, q, s).then((r) => {
      fini = true;
      return r;
    });
    await attendre(() => fini, 2000).catch(() => undefined);
    expect(fini, 'le locataire 2 a attendu la publication du locataire 1').toBe(true);
    p1.liberer();
    await Promise.all([pb, pc]);
  });

  it(`INV-04 : ${ISOLEE.replace('%s', 'application')}`, async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const r1 = await preparer(b.registre, t, q, 'm/k.png', 2);
    const r2 = await preparer(b.registre, t, q, 'm/k.png', 3, { application: 'app2' });
    const p1 = suspendre(s, 'm/k.png', 2);
    const pb = promo(b.registre, t, r1.reservation, q, s);
    await attendre(() => p1.atteint);
    let fini = false;
    const pc = promo(b.registre, t, r2.reservation, q, s, { application: 'app2' }).then((r) => {
      fini = true;
      return r;
    });
    await attendre(() => fini, 2000).catch(() => undefined);
    expect(fini, 'l’application 2 a attendu la publication de l’application 1').toBe(true);
    p1.liberer();
    await Promise.all([pb, pc]);
  });

  it('INV-04 : une promotion d’une AUTRE clé du même locataire et de la même application n’attend pas non plus', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const r1 = await preparer(b.registre, t, q, 'm/a.png', 2);
    const r2 = await preparer(b.registre, t, q, 'm/b.png', 3);
    const p1 = suspendre(s, 'm/a.png', 2);
    const pb = promo(b.registre, t, r1.reservation, q, s);
    await attendre(() => p1.atteint);
    let fini = false;
    const pc = promo(b.registre, t, r2.reservation, q, s).then((r) => {
      fini = true;
      return r;
    });
    await attendre(() => fini, 2000).catch(() => undefined);
    expect(fini, 'une autre clé a attendu').toBe(true);
    p1.liberer();
    await Promise.all([pb, pc]);
  });

  it('INV-04 : la dernière confirmée est lue APRÈS l’obtention du tour — une promotion devenue périmée pendant son attente n’écrit jamais son objet', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const rb = await preparer(b.registre, t, q, 'm/k.png', 2);
    const rw = await preparer(b.registre, t, q, 'm/k.png', 3);
    const rz = await preparer(b.registre, t, q, 'm/k.png', 4);
    const puts: number[] = [];
    const p1 = suspendre(s, 'm/k.png', 2);
    const suspendu = s.avantDeposer;
    s.avantDeposer = async (c, o) => {
      if (c === 'm/k.png') puts.push(o[9] ?? -1);
      await suspendu?.(c, o);
    };
    const pb = promo(b.registre, t, rb.reservation, q, s);
    await attendre(() => p1.atteint);
    // W confirme puis attend son tour derrière B ; pendant cette attente, Z (confirmation interrompue avant sa copie) la remplace.
    const pw = promo(b.registre, t, rw.reservation, q, s);
    await attendre(async () => (await b.registre.lire(rw.reservation))?.etat === 'CONFIRMEE');
    await pause(100);
    expect(await b.registre.confirmer(rz.reservation, 1000)).toBe(true);
    p1.liberer();
    await Promise.all([pb, pw]);
    expect(puts, 'W, devenue périmée pendant son attente, a écrit son objet (courante lue avant le tour)').toEqual([2]);
    expect(s.m.has(clePublicationDe(rw.reservation)), 'publication périmée de W non effacée').toBe(false);
  });

  it('DAT-12 : la PURGE pose « à publier » sur la réservation qu’elle ferme — la réconciliation efface la publication écrite après elle', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const t0 = new Date('2026-12-14T10:00:00Z');
    const x = await preparer(b.registre, t, q, 'm/k.png', 2, { maintenant: t0, echeanceMs: 1000 });
    await purgerReservationsAbandonnees(b.registre, () => q, new Date(t0.getTime() + 5000));
    const attente = await enAttente(b.registre, t);
    expect(
      attente.map((r) => r.id),
      'la purge n’a pas marqué la réservation fermée comme « à publier »',
    ).toEqual([x.reservation]);
    // Publication écrite par une promotion en vol APRÈS le passage de la purge (arrêt avant d'avoir pu l'effacer).
    s.m.set(clePublicationDe(x.reservation), PNG(1000, 2));
    await tourPurgeReservations(
      b.registre,
      () => q,
      loin,
      () => undefined,
      () => s,
    );
    expect(s.m.has(clePublicationDe(x.reservation)), 'publication orpheline non nettoyée').toBe(false);
    expect(await enAttente(b.registre, t)).toEqual([]);
  });

  it('INV-04 (R1) : sans exclusion entre processus (autre réplique, verrou perdu), le PUT tardif de B est RÉTABLI sur la courante C ; la publication de C est retenue tant que B reste à publier, puis effacée', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const rb = await preparer(b.registre, t, q, 'm/k.png', 2);
    const rc = await preparer(b.registre, t, q, 'm/k.png', 3);
    const proc = autreProcessus(b.registre);
    const p1 = suspendre(s, 'm/k.png', 2);
    const pb = promo(proc, t, rb.reservation, q, s);
    await attendre(() => p1.atteint);
    // C promeut pendant le PUT de B, sans rien attendre : la clé porte C.
    expect(await promo(proc, t, rc.reservation, q, s)).toEqual({ type: 'image/png', chiffre: false });
    expect(s.m.get('m/k.png')?.[9]).toBe(3);
    expect(s.m.has(clePublicationDe(rc.reservation)), 'publication de C effacée alors que B peut encore atterrir').toBe(
      true,
    );
    p1.liberer();
    await pb;
    expect(s.m.get('m/k.png')?.[9], 'le PUT tardif de B a laissé la clé périmée').toBe(3);
    expect((await b.registre.lireConfirmee(t, 'app', 'm/k.png'))?.id).toBe(rc.reservation);
    expect([...s.m.keys()], 'publications laissées dans la zone servie').toEqual(['m/k.png']);
    expect(q.m.size).toBe(0);
    expect(await enAttente(b.registre, t)).toEqual([]);
  });

  it('DAT-12 (R3) : l’attente de la publication précédente est BORNÉE — erreur métier PublicationOccupee, réservation déjà confirmée, le rejeu achève', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const rb = await preparer(b.registre, t, q, 'm/k.png', 2);
    const rc = await preparer(b.registre, t, q, 'm/k.png', 3);
    const p1 = suspendre(s, 'm/k.png', 2);
    const pb = promo(b.registre, t, rb.reservation, q, s);
    await attendre(() => p1.atteint);
    const debut = Date.now();
    await expect(promo(b.registre, t, rc.reservation, q, s, { attentePublicationMs: 200 })).rejects.toBeInstanceOf(
      PublicationOccupee,
    );
    expect(Date.now() - debut, 'attente non bornée').toBeLessThan(3000);
    expect((await b.registre.lire(rc.reservation))?.etat, 'la confirmation de C doit subsister').toBe('CONFIRMEE');
    p1.liberer();
    await pb;
    expect(await promo(b.registre, t, rc.reservation, q, s)).toEqual({ type: 'image/png', chiffre: false });
    expect(s.m.get('m/k.png')?.[9]).toBe(3);
    expect([...s.m.keys()]).toEqual(['m/k.png']);
  });

  it('DAT-12 (R4) : 201 lignes en échec permanent (application non provisionnée) devant une ligne saine ne l’empêchent pas d’être achevée ; leur reprise est espacée', async () => {
    const b = faire();
    const t = await b.locataire();
    const q = depot();
    const s = depot();
    const mortes = 201;
    for (let i = 0; i < mortes; i++) {
      const e = await envoi(b.registre, t, `m/m${String(i)}.png`, { application: 'app-inconnue' });
      expect(await b.registre.confirmer(e.reservation, 1000)).toBe(true);
    }
    await pause(5);
    const saine = await preparer(b.registre, t, q, 'm/saine.png', 7);
    const arret = suspendre(s, 'm/saine.png', 7);
    arret.liberer();
    // Publication écrite, puis arrêt avant la copie : la ligne reste « à publier », plus récente que les mortes.
    s.m.set(clePublicationDe(saine.reservation), PNG(1000, 7));
    expect(await b.registre.confirmer(saine.reservation, 1000)).toBe(true);
    s.avantDeposer = undefined;
    const maintenant = new Date(Date.now() + 600_000);
    const tour = () =>
      reconcilierPublications(
        b.registre,
        () => q,
        (r) => {
          if (r.application === 'app-inconnue') throw new Error('stockage des médias non provisionné');
          return s;
        },
        maintenant,
      );
    let saineServie = false;
    const bilans = [];
    for (let i = 0; i < 3 && !saineServie; i++) {
      bilans.push(await tour());
      saineServie = s.m.get('m/saine.png')?.[9] === 7;
    }
    expect(saineServie, `ligne saine jamais servie : ${JSON.stringify(bilans)}`).toBe(true);
    // Reprise espacée : après quelques échecs, les lignes mortes ne sont plus reprises à chaque tour.
    for (let i = 0; i < 5; i++) await tour();
    expect((await tour()).echecs, 'les lignes en échec permanent sont reprises à chaque tour').toBe(0);
    // Le temps passe : elles sont reprises de nouveau.
    const plusTard = new Date(maintenant.getTime() + 7 * 3600_000);
    const apres = await reconcilierPublications(
      b.registre,
      () => q,
      () => {
        throw new Error('stockage des médias non provisionné');
      },
      plusTard,
    );
    expect(apres.echecs).toBeGreaterThan(0);
  }, 120_000);
});

describe('INV-04, DAT-12 — sur PostgreSQL réel : connexion coupée par la base, pool préservé', () => {
  it('INV-04 (R1) : la base coupe TOUTES les connexions applicatives pendant le PUT de B — C n’écrase pas la courante et la clé servie finit sur C', async () => {
    const registre = new RegistreUsagePg(pool);
    const t = await locatairePg();
    const q = depot();
    const s = depot();
    const rb = await preparer(registre, t, q, 'm/k.png', 2);
    const rc = await preparer(registre, t, q, 'm/k.png', 3);
    const p1 = suspendre(s, 'm/k.png', 2);
    const pb = promo(registre, t, rb.reservation, q, s);
    await attendre(() => p1.atteint);
    await proprietaire.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND usename = 'souverain_app'",
    );
    await pause(200);
    const pc = promo(registre, t, rc.reservation, q, s);
    await pause(300);
    p1.liberer();
    await Promise.all([pb, pc]);
    expect(s.m.get('m/k.png')?.[9], 'C acquittée mais la clé servie porte B périmée').toBe(3);
    expect((await registre.lireConfirmee(t, 'app', 'm/k.png'))?.id).toBe(rc.reservation);
    expect([...s.m.keys()]).toEqual(['m/k.png']);
    expect(await enAttente(registre, t)).toEqual([]);
  });

  it('DAT-12 (R2) : 12 promotions de la même clé en attente n’occupent aucune connexion — une requête sans rapport reste servie et le pool n’est pas saturé', async () => {
    const registre = new RegistreUsagePg(pool);
    const t = await locatairePg();
    const q = depot();
    const s = depot();
    const rempli = new Map<string, number>();
    const premiere = await preparer(registre, t, q, 'm/k.png', 50);
    rempli.set(premiere.reservation, 50);
    const p1 = suspendre(s, 'm/k.png', 50);
    const promotions = [promo(registre, t, premiere.reservation, q, s)];
    await attendre(() => p1.atteint);
    for (let i = 1; i < 12; i++) {
      const e = await preparer(registre, t, q, 'm/k.png', 50 + i);
      rempli.set(e.reservation, 50 + i);
      promotions.push(promo(registre, t, e.reservation, q, s));
      // Confirmations espacées : des confirmations simultanées de la même clé échouent en 40001 (sérialisable), sans rapport ici.
      await attendre(async () => (await registre.lire(e.reservation))?.etat === 'CONFIRMEE');
    }
    await pause(500);
    const sonde = await Promise.race([
      pool.query('SELECT 1 AS un').then(() => 'servie'),
      pause(2000).then(() => 'gelee'),
    ]);
    expect(sonde, 'le pool de connexions est saturé par les promotions en attente').toBe('servie');
    expect(pool.waitingCount, 'des requêtes attendent une connexion').toBe(0);
    p1.liberer();
    await Promise.all(promotions);
    const courante = await registre.lireConfirmee(t, 'app', 'm/k.png');
    expect(s.m.get('m/k.png')?.[9], 'la clé servie n’est pas la dernière confirmée').toBe(
      rempli.get(courante?.id ?? ''),
    );
    expect([...s.m.keys()]).toEqual(['m/k.png']);
  }, 60_000);
});
