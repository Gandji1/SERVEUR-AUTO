/**
 * T3-03 — compléments de vérification indépendante : BAK-01 (états sauvegardés, valeurs en dur), BAK-02 (la tâche
 * de fond applique la rétention, via tourSauvegardes et via demarrer()), BAK-04 (frontière hebdomadaire exacte de
 * la vérification), BAK-07 (l'alerte d'un tour entier en échec et l'alerte de sauvegarde parviennent à l'astreinte).
 * PostgreSQL réel, chiffrement `age` réel ; le site de sauvegarde S3 est un serveur local d'essai (Garage : non
 * vérifié ici).
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { ChiffreurAge } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import {
  ETATS_SAUVEGARDES,
  JOURS_ENTRE_VERIFICATIONS,
  planifierQuotidiennes,
  sauvegarder,
  sujetsActifs,
  verifierIntegrite,
  type MoteurSauvegardes,
} from '../../apps/api/src/domaine/sauvegardes.js';
import { demarrerSauvegardes, tourSauvegardes } from '../../apps/api/src/domaine/sauvegardes-fond.js';
import { demarrer } from '../../apps/api/src/principal.js';
import { baseDeTest } from './base.js';
import {
  creerApplicationEtat,
  DepotMemoire,
  genererCles,
  octets,
  SourceMemoire,
  SourcesMemoire,
} from './sauvegardes-banc.js';

const MS_JOUR = 86_400_000;
const cles = genererCles();
const dossier = mkdtempSync(join(tmpdir(), 'h8-bak-'));
const alertes: { niveau: string; message: string; champs: Record<string, unknown> }[] = [];
const depot = new DepotMemoire();
const sources = new SourcesMemoire();
let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;

const moteur = (horloge: Date, o: Partial<MoteurSauvegardes> = {}): MoteurSauvegardes => ({
  pool,
  depot,
  chiffreur: new ChiffreurAge(),
  destinataire: cles.destinataire,
  identite: () => Promise.resolve(cles.identite),
  sources,
  maintenant: () => horloge,
  alerter: (niveau, message, champs) => alertes.push({ niveau, message, champs }),
  ...o,
});
const source = (d: Record<string, string>): SourceMemoire =>
  new SourceMemoire(new Map(Object.entries(d).map(([k, v]) => [k, octets(v)])));
const lignes = async (sql: string, p: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await pool.query(sql, p)).rows as Record<string, unknown>[];

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
}, 120_000);
afterAll(async () => {
  await fermer();
  rmSync(dossier, { recursive: true, force: true });
});

describe('BAK-01 — tous les états applicatifs du contrat contre l’ensemble sauvegardé / exclu (valeurs en dur)', () => {
  /** Les 13 états de la table `applications` (migration 0027), posés en dur : jamais lus du code testé. */
  const SAUVEGARDES = ['EN_SERVICE', 'DEGRADEE', 'ARRETEE', 'DESACTIVEE', 'SUSPENDUE', 'MISE_A_JOUR', 'RETOUR_ARRIERE'];
  const EXCLUS = ['BROUILLON', 'PROVISIONNEMENT', 'ECHEC', 'SUPPRESSION', 'RETENTION', 'SUPPRIMEE'];

  it('BAK-01 : la base n’admet que ces 13 états (un état nouveau force à décider s’il est sauvegardé)', async () => {
    const r = await lignes(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'applications'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%BROUILLON%'`,
    );
    expect(r).toHaveLength(1);
    const admis = [...String(r[0]?.['def']).matchAll(/'([A-Z_]+)'/g)].map((x) => x[1]).sort();
    expect(admis).toEqual([...SAUVEGARDES, ...EXCLUS].sort());
    expect([...ETATS_SAUVEGARDES].sort()).toEqual([...SAUVEGARDES].sort());
  });

  it('BAK-01 : une application dans chacun des 7 états actifs est sauvegardée, aucune dans les 6 autres', async () => {
    const parEtat: Record<string, string> = {};
    for (const etat of [...SAUVEGARDES, ...EXCLUS]) {
      const id = await creerApplicationEtat(proprietaire, etat);
      parEtat[etat] = id;
      sources.parSujet.set(`application:${id}`, source({ base: `donnee-${etat}` }));
    }
    const t = new Date('2027-05-04T10:00:00.000Z');
    const attendus = SAUVEGARDES.map((e) => `application:${parEtat[e] ?? ''}`).sort();
    expect((await sujetsActifs(moteur(t, { sujetsPlateforme: [] }))).map((s) => s.sujet).sort()).toEqual(attendus);
    const bilan = await planifierQuotidiennes(moteur(t, { sujetsPlateforme: [] }));
    expect(bilan.echecs).toEqual([]);
    expect(bilan.produites.map((p) => p.sujet).sort()).toEqual(attendus);
    for (const etat of EXCLUS)
      expect(
        await lignes('SELECT 1 FROM sauvegardes WHERE application_id = $1', [parEtat[etat]]),
        `état exclu ${etat}`,
      ).toHaveLength(0);
    for (const etat of SAUVEGARDES)
      expect(
        await lignes("SELECT 1 FROM sauvegardes WHERE application_id = $1 AND etat = 'REUSSIE'", [parEtat[etat]]),
        `état sauvegardé ${etat}`,
      ).toHaveLength(1);
  });
});

describe('BAK-02 — la tâche de fond applique la rétention (tourSauvegardes)', () => {
  it('BAK-02 BAK-01 : un tour à J+31 expire la quotidienne (30 j) et garde la manuelle (86 j) ; rien à J+29', async () => {
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    const sujet = `application:${id}` as const;
    sources.parSujet.set(sujet, source({ base: 'donnee-retention' }));
    const c0 = new Date('2027-06-01T08:00:00.000Z');
    const avant = { sujetsPlateforme: [] as never[] };
    await sauvegarder(moteur(c0, avant), sujet, { declencheur: 'automatique', auteur: 'essai' });
    await sauvegarder(moteur(c0, avant), sujet, { declencheur: 'manuelle', auteur: 'essai' });
    const etats = async (): Promise<string[]> =>
      (await lignes('SELECT declencheur, etat FROM sauvegardes WHERE sujet = $1 ORDER BY debut, declencheur', [sujet]))
        .filter((l) => l['declencheur'] !== 'finale')
        .map((l) => `${String(l['declencheur'])}:${String(l['etat'])}`);
    const t29 = await tourSauvegardes(moteur(new Date(c0.getTime() + 29 * MS_JOUR), avant));
    expect(t29?.purgesDemandees).toBe(0);
    const t31 = await tourSauvegardes(moteur(new Date(c0.getTime() + 31 * MS_JOUR), avant));
    expect(t31?.purgesDemandees, 'le tour applique la rétention').toBe(1);
    expect(await etats()).toContain('automatique:EXPIREE');
    expect(await etats()).toContain('manuelle:REUSSIE');
  });
});

describe('BAK-04 — vérification hebdomadaire : frontière exacte de 7 jours', () => {
  it('BAK-04 : un objet vérifié à T n’est pas revérifié à T + 7 j − 1 ms, il l’est à T + 7 j exactement', async () => {
    expect(JOURS_ENTRE_VERIFICATIONS).toBe(7);
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    const sujet = `application:${id}` as const;
    sources.parSujet.set(sujet, source({ base: 'donnee-verification' }));
    // Postérieure à toutes les dates des autres tests du fichier : tous les objets sont vérifiés à `t`.
    const t = new Date('2028-01-01T12:00:00.000Z');
    await sauvegarder(moteur(t), sujet, { declencheur: 'manuelle', auteur: 'essai' });
    const total = (await verifierIntegrite(moteur(t))).verifies;
    expect(total).toBeGreaterThan(0);
    const SEPT = 7 * MS_JOUR;
    expect((await verifierIntegrite(moteur(new Date(t.getTime() + 1)))).verifies, 'à T + 1 ms').toBe(0);
    expect(
      (await verifierIntegrite(moteur(new Date(t.getTime() + SEPT - 1)))).verifies,
      'à 6 j 23 h 59 min 59,999 s',
    ).toBe(0);
    const a7 = await verifierIntegrite(moteur(new Date(t.getTime() + SEPT)));
    expect(a7.verifies, 'à 7 j exactement').toBe(total);
    expect(a7.conformes).toBe(total);
    // Et la fois suivante repart de cette date.
    expect((await verifierIntegrite(moteur(new Date(t.getTime() + 2 * SEPT - 1)))).verifies).toBe(0);
    expect((await verifierIntegrite(moteur(new Date(t.getTime() + 2 * SEPT)))).verifies).toBe(total);
  });
});

describe('BAK-07 — alerte d’un tour entier en échec', () => {
  it('BAK-07 : un tour qui échoue en entier est transmis par `alerter` (niveau erreur, sans fuite)', async () => {
    const recues: { niveau: string; message: string; champs: Record<string, unknown> }[] = [];
    const casse = {
      connect: () => Promise.reject(new Error('SECRET-CONNEXION base injoignable')),
    } as unknown as pg.Pool;
    const arret = demarrerSauvegardes(
      { ...moteur(new Date()), pool: casse, alerter: (n, m, c) => recues.push({ niveau: n, message: m, champs: c }) },
      1000,
    );
    try {
      const fin = Date.now() + 10_000;
      while (Date.now() < fin && recues.length === 0) await new Promise((ok) => setTimeout(ok, 100));
      expect(recues[0]?.niveau).toBe('erreur');
      expect(recues[0]?.message).toBe('sauvegardes : tour en échec');
      expect(JSON.stringify(recues[0])).not.toContain('SECRET-CONNEXION');
    } finally {
      await arret();
    }
  }, 30_000);
});

describe('BAK-01 BAK-02 BAK-07 — point d’entrée demarrer() : la tâche de fond applique la rétention et alerte l’astreinte', () => {
  const objetsS3 = new Map<string, Buffer>();
  const postsAstreinte: string[] = [];
  let s3: Server;
  let astreinte: Server;
  let urlS3 = '';
  let urlAstreinte = '';
  const fichierCle = join(dossier, 'cle.json');
  const donnees = join(dossier, 'supervision');
  const fichierSources = join(dossier, 'sources.json');
  const fichierSourcesCasse = join(dossier, 'sources-casse.json');

  const ecouter = async (s: Server): Promise<string> => {
    await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
    return `http://127.0.0.1:${String((s.address() as { port: number }).port)}`;
  };
  const envBase = (b: Awaited<ReturnType<typeof baseDeTest>>, sourcesJson: string): Record<string, string> => ({
    SOUVERAIN_PROFIL: 'dev',
    SOUVERAIN_PG_MIGRATION: b.url,
    SOUVERAIN_PG_APP: b.urlApp,
    SOUVERAIN_ECOUTE: '127.0.0.1:0',
    SOUVERAIN_CONSOMMATION_INTERVALLE_S: '86400',
    SOUVERAIN_SAUVEGARDES_S3: urlS3,
    SOUVERAIN_SAUVEGARDES_REGION: 'souverain',
    SOUVERAIN_SAUVEGARDES_COMPARTIMENT: 'sauvegardes',
    SOUVERAIN_SAUVEGARDES_CLE: fichierCle,
    SOUVERAIN_SAUVEGARDES_DESTINATAIRE: cles.destinataire,
    SOUVERAIN_SAUVEGARDES_SOURCES: sourcesJson,
    SOUVERAIN_SAUVEGARDES_INTERVALLE_S: '1',
  });
  const attendre = async (condition: () => Promise<boolean> | boolean, ms = 40_000): Promise<boolean> => {
    const fin = Date.now() + ms;
    while (Date.now() < fin) {
      if (await condition()) return true;
      await new Promise((ok) => setTimeout(ok, 500));
    }
    return false;
  };

  beforeAll(async () => {
    writeFileSync(
      fichierCle,
      JSON.stringify({ id: `GK${randomBytes(12).toString('hex')}`, secret: randomBytes(32).toString('hex') }),
    );
    mkdirSync(donnees);
    writeFileSync(join(donnees, 'regles.yaml'), 'regle: essai');
    writeFileSync(fichierSources, JSON.stringify({ plateforme: { supervision: { dossiers: { regles: donnees } } } }));
    // Dossier inexistant : l'export de la plateforme échoue, la sauvegarde est en ECHEC et alertée (BAK-07).
    writeFileSync(
      fichierSourcesCasse,
      JSON.stringify({ plateforme: { supervision: { dossiers: { regles: join(dossier, 'absent') } } } }),
    );
    s3 = createServer((req, rep) => {
      const chemin = (req.url ?? '').split('?')[0] ?? '';
      const morceaux: Buffer[] = [];
      req.on('data', (c: Buffer) => morceaux.push(c));
      req.on('end', () => {
        if (req.method === 'PUT') {
          objetsS3.set(chemin, Buffer.concat(morceaux));
          rep.writeHead(200);
          rep.end();
        } else if (objetsS3.has(chemin)) {
          const o = objetsS3.get(chemin) ?? Buffer.alloc(0);
          rep.writeHead(200, { 'content-length': String(o.length) });
          rep.end(req.method === 'HEAD' ? undefined : o);
        } else {
          rep.writeHead(404);
          rep.end();
        }
      });
    });
    astreinte = createServer((req, rep) => {
      const morceaux: Buffer[] = [];
      req.on('data', (c: Buffer) => morceaux.push(c));
      req.on('end', () => {
        postsAstreinte.push(`${req.method ?? ''} ${Buffer.concat(morceaux).toString('utf8')}`);
        rep.writeHead(200);
        rep.end();
      });
    });
    urlS3 = await ecouter(s3);
    urlAstreinte = await ecouter(astreinte);
  });
  afterAll(() => {
    s3.close();
    astreinte.close();
  });

  it('BAK-02 : demarrer() lance un tour qui applique la rétention — une sauvegarde échue est expirée par la tâche de fond', async () => {
    const b = await baseDeTest();
    try {
      // Une ancienne sauvegarde de la plateforme dont la rétention est échue depuis un jour.
      const ancienne = await b.proprietaire.query<{ id: string }>(
        `INSERT INTO sauvegardes (sujet, declencheur, reference, auteur, debut)
         VALUES ('plateforme:supervision', 'manuelle', true, 'essai', now() - interval '120 days') RETURNING id`,
      );
      const idAncienne = ancienne.rows[0]?.id ?? '';
      await b.proprietaire.query(
        `UPDATE sauvegardes SET etat = 'REUSSIE', fin = debut + interval '1 minute',
                retention_jusqu_a = now() - interval '1 day' WHERE id = $1`,
        [idAncienne],
      );
      const s = await demarrer(envBase(b, fichierSources));
      try {
        const ok = await attendre(
          async () =>
            (await b.pool.query<{ etat: string }>('SELECT etat FROM sauvegardes WHERE id = $1', [idAncienne])).rows[0]
              ?.etat === 'EXPIREE',
        );
        expect(ok, 'la sauvegarde échue n’a pas été expirée par la tâche de fond').toBe(true);
        expect(
          (
            await b.pool.query<{ n: string }>(
              "SELECT count(*) AS n FROM sauvegardes WHERE sujet = 'plateforme:supervision' AND etat = 'REUSSIE'",
            )
          ).rows[0]?.n,
          'la sauvegarde du jour existe et reste',
        ).toBe('1');
      } finally {
        await s.fermer();
      }
    } finally {
      await b.fermer();
    }
  }, 120_000);

  it('BAK-07 : une sauvegarde échouée dans le point d’entrée est remise à l’astreinte (SOUVERAIN_ALERTES_URL), à chacune des 3 tentatives du jour puis plus', async () => {
    const b = await baseDeTest();
    try {
      postsAstreinte.length = 0;
      const s = await demarrer({ ...envBase(b, fichierSourcesCasse), SOUVERAIN_ALERTES_URL: urlAstreinte });
      try {
        const ok = await attendre(() => postsAstreinte.some((p) => p.includes('sauvegarde échouée')));
        expect(ok, 'aucune alerte reçue par l’astreinte').toBe(true);
        const corps = JSON.parse(postsAstreinte.find((p) => p.includes('sauvegarde échouée'))?.slice(5) ?? '{}') as {
          niveau: string;
          message: string;
        };
        expect(corps.niveau).toBe('erreur');
        expect(corps.message).toBe('sauvegarde échouée : plateforme:supervision (BAK-07)');
        // Trois tentatives par jour (une alerte par tentative échouée), puis plus rien : pas d'alerte à chaque tour.
        await new Promise((ok2) => setTimeout(ok2, 7000));
        expect(postsAstreinte.filter((p) => p.includes('sauvegarde échouée'))).toHaveLength(3);
      } finally {
        await s.fermer();
      }
    } finally {
      await b.fermer();
    }
  }, 120_000);
});
