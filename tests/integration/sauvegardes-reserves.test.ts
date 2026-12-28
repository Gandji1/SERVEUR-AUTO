/**
 * T3-03 (reprise après vérification indépendante) — trous comblés : rétention quotidienne de 30 jours posée en
 * dur (BAK-01, BAK-02), contrôle de la somme du chiffré sans identité de restauration (BAK-04), vérification
 * hebdomadaire des journaux archivés (BAK-04), chaîne de journaux qui commence au segment de la copie physique et
 * fin de vie refusée avant l'échéance par la base (BAK-02), configuration de la supervision et inventaire (BAK-08).
 * PostgreSQL et age réels ; dépôt en mémoire (Garage : non vérifié ici).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { ChiffreurAge, sha256 } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import {
  archiverJournaux,
  expirerEchues,
  planifierQuotidiennes,
  restaurer,
  restaurerAInstant,
  sauvegarder,
  supprimerSelonRetention,
  telecharger,
  verifierIntegrite,
  type ElementRef,
  type MoteurSauvegardes,
  type PorteJournaux,
  type SegmentEnAttente,
  type SourceSujet,
} from '../../apps/api/src/domaine/sauvegardes.js';
import { sourcePour, sourceSupervision } from '../../apps/api/src/domaine/sauvegardes-sources.js';
import { baseDeTest } from './base.js';
import {
  creerApplicationEtat,
  DepotMemoire,
  genererCles,
  octets,
  SourceMemoire,
  SourcesMemoire,
} from './sauvegardes-banc.js';

const R = new URL('../../', import.meta.url).pathname;
const MS_JOUR = 86_400_000;
/** BAK-01, TDR §16.1 : 30 jours, posés en dur (jamais lus du code testé). */
const TRENTE_JOURS_MS = 30 * MS_JOUR;
const cles = genererCles();
let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
const depot = new DepotMemoire();
const sources = new SourcesMemoire();
const alertes: { niveau: string; message: string }[] = [];
const moteur = (horloge: Date = new Date(), o: Partial<MoteurSauvegardes> = {}): MoteurSauvegardes => ({
  pool,
  depot,
  chiffreur: new ChiffreurAge(),
  destinataire: cles.destinataire,
  identite: () => Promise.resolve(cles.identite),
  sources,
  maintenant: () => horloge,
  alerter: (niveau, message) => alertes.push({ niveau, message }),
  tailleSegment: 1024 * 1024,
  ...o,
});
const lignes = async (sql: string, p: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await pool.query(sql, p)).rows as Record<string, unknown>[];
const source = (d: Record<string, string>): SourceMemoire =>
  new SourceMemoire(new Map(Object.entries(d).map(([k, v]) => [k, octets(v)])));

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
});
afterAll(async () => {
  await fermer();
});

describe('M12 BAK-01 BAK-02 — rétention d’une sauvegarde quotidienne : 30 jours exactement', () => {
  it('BAK-01 BAK-02 : échéance à J+30 exacte (rien à J+30 moins 1 ms), la référence (86 j) reste', async () => {
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    const sujet = `application:${id}` as const;
    sources.parSujet.set(sujet, source({ base: 'donnee' }));
    const c0 = new Date('2027-03-01T10:00:00.000Z');
    const jour = (n: number): Date => new Date(c0.getTime() + n * MS_JOUR);
    for (const n of [0, 1, 2]) await planifierQuotidiennes(moteur(jour(n), { sujetsPlateforme: [] }));
    const l = await lignes(
      'SELECT id, reference, fin, retention_jusqu_a FROM sauvegardes WHERE sujet = $1 ORDER BY debut',
      [sujet],
    );
    expect(l.map((x) => x['reference'])).toEqual([true, false, false]);
    const quotidienne = l[1] as { id: string; fin: Date; retention_jusqu_a: Date };
    expect(quotidienne.retention_jusqu_a.getTime() - quotidienne.fin.getTime()).toBe(TRENTE_JOURS_MS);
    const echeance = quotidienne.retention_jusqu_a;
    await expect(
      supprimerSelonRetention(moteur(new Date(echeance.getTime() - 1)), quotidienne.id),
    ).rejects.toMatchObject({ code: 'RETENTION_ACTIVE' });
    const etat = async (): Promise<string[]> =>
      (await lignes('SELECT etat FROM sauvegardes WHERE sujet = $1 ORDER BY debut', [sujet])).map((x) =>
        String(x['etat']),
      );
    await expirerEchues(moteur(new Date(echeance.getTime() - 1)));
    expect(await etat()).toEqual(['REUSSIE', 'REUSSIE', 'REUSSIE']);
    expect(await expirerEchues(moteur(echeance))).toBe(1);
    expect(await etat()).toEqual(['REUSSIE', 'EXPIREE', 'REUSSIE']);
    const ref = l[0] as { fin: Date; retention_jusqu_a: Date };
    expect(ref.retention_jusqu_a.getTime() - ref.fin.getTime()).toBe(86 * MS_JOUR);
  });
});

describe('M17 BAK-04 — somme du chiffré contrôlée sans identité de restauration', () => {
  it('BAK-04 : sans identité, un objet altéré est « corrompu » (somme) et le téléchargement refuse avec BACKUP_CORRUPTED', async () => {
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    const sujet = `application:${id}` as const;
    sources.parSujet.set(sujet, source({ base: 'SECRET-M17' }));
    const t = new Date('2027-04-01T10:00:00.000Z');
    const s = await sauvegarder(moteur(t), sujet, { declencheur: 'manuelle', auteur: 'essai' });
    const cle = String(
      (await lignes('SELECT cle_depot FROM elements_sauvegarde WHERE sauvegarde_id = $1', [s.id]))[0]?.['cle_depot'],
    );
    const o = depot.objets.get(cle) ?? new Uint8Array();
    // Altération hors de l'en-tête age : sans déchiffrement, seule la somme du catalogue peut la voir.
    o[o.length - 3] = (o[o.length - 3] ?? 0) ^ 0x21;
    await expect(
      telecharger(moteur(t), { sauvegardeId: s.id, element: 'base', auteur: 'essai' }),
    ).rejects.toMatchObject({
      code: 'BACKUP_CORRUPTED',
    });
    const sansIdentite = moteur(new Date(t.getTime() + 8 * MS_JOUR), { identite: undefined });
    const avant = alertes.length;
    const bilan = await verifierIntegrite(sansIdentite);
    expect(bilan.anomalies).toContainEqual({ objet: `${sujet}/base`, resultat: 'corrompu' });
    const v = await lignes("SELECT resultat, profondeur FROM verifications_sauvegarde WHERE resultat = 'corrompu'");
    expect(v.every((x) => x['profondeur'] === 'somme')).toBe(true);
    expect(alertes.slice(avant).some((a) => a.message.includes('corrompu'))).toBe(true);
  });
});

describe('M18b BAK-04 — vérification hebdomadaire des journaux archivés', () => {
  const attente: SegmentEnAttente[] = [];
  const porte: PorteJournaux = {
    enAttente: () => Promise.resolve([...attente]),
    lire: (_g, s) => Promise.resolve(octets(`SECRET-WAL-${s}`)),
    acquitter: (_g, s) => {
      const i = attente.findIndex((a) => a.nom === s);
      if (i >= 0) attente.splice(i, 1);
      return Promise.resolve();
    },
  };
  it('BAK-04 : un journal archivé altéré ou absent est détecté, enregistré et alerté ; les autres restent conformes', async () => {
    const t = new Date('2027-05-01T10:00:00.000Z');
    const noms = ['000000010000000000000021', '000000010000000000000022', '000000010000000000000023'];
    for (const nom of noms) attente.push({ nom, produitLe: t });
    expect((await archiverJournaux(moteur(t, { journaux: porte }), 'g3')).archives).toBe(3);
    const m = moteur(new Date(t.getTime() + MS_JOUR), { journaux: porte });
    const sain = await verifierIntegrite(m);
    expect(sain.anomalies.filter((x) => x.objet.startsWith('journal'))).toEqual([]);
    expect((await lignes("SELECT 1 FROM verifications_sauvegarde WHERE objet_type = 'journal'")).length).toBe(3);
    const [a, b] = [`journaux/g3/${noms[0] ?? ''}.age`, `journaux/g3/${noms[1] ?? ''}.age`];
    const o = depot.objets.get(a) ?? new Uint8Array();
    o[o.length - 2] = (o[o.length - 2] ?? 0) ^ 0xff;
    depot.objets.delete(b);
    const avant = alertes.length;
    const bilan = await verifierIntegrite(moteur(new Date(t.getTime() + 9 * MS_JOUR), { journaux: porte }));
    expect(bilan.anomalies.filter((x) => x.objet.startsWith('journal'))).toEqual([
      { objet: `journal g3/${noms[0] ?? ''}`, resultat: 'corrompu' },
      { objet: `journal g3/${noms[1] ?? ''}`, resultat: 'absent' },
    ]);
    expect(alertes.slice(avant).filter((x) => x.message.includes('BAK-04'))).toHaveLength(2);
    const sansIdentite = await verifierIntegrite(moteur(new Date(t.getTime() + 18 * MS_JOUR), { identite: undefined }));
    expect(
      sansIdentite.anomalies
        .filter((x) => x.objet.startsWith('journal'))
        .map((x) => x.resultat)
        .sort(),
    ).toEqual(['absent', 'corrompu']);
  });
});

describe('BAK-02 (d) — la base refuse la fin de vie avant l’échéance de rétention (0053)', () => {
  const reussie = async (fin: Date, retention: Date): Promise<string> => {
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    const s = await pool.query<{ id: string }>(
      "INSERT INTO sauvegardes (sujet, application_id, declencheur, auteur, debut) VALUES ($1, $2, 'manuelle', 'essai', $3) RETURNING id",
      [`application:${id}`, id, new Date(fin.getTime() - 1000)],
    );
    const sid = s.rows[0]?.id ?? '';
    await pool.query("UPDATE sauvegardes SET etat = 'REUSSIE', fin = $2, retention_jusqu_a = $3 WHERE id = $1", [
      sid,
      fin,
      retention,
    ]);
    return sid;
  };
  const expirer = (id: string, le: Date): Promise<unknown> =>
    pool.query("UPDATE sauvegardes SET etat = 'EXPIREE', expiree_le = $2 WHERE id = $1", [id, le]);
  it('BAK-02 : REUSSIE vers EXPIREE avant retention_jusqu_a est refusée par la base ; à l’échéance exacte elle passe', async () => {
    const fin = new Date('2027-06-01T00:00:00.000Z');
    const retention = new Date(fin.getTime() + TRENTE_JOURS_MS);
    const id = await reussie(fin, retention);
    await expect(expirer(id, new Date(retention.getTime() - 1))).rejects.toMatchObject({ code: '42501' });
    await expect(expirer(id, new Date(fin.getTime()))).rejects.toMatchObject({ code: '42501' });
    await expirer(id, retention);
    expect((await lignes('SELECT etat FROM sauvegardes WHERE id = $1', [id]))[0]?.['etat']).toBe('EXPIREE');
  });
});

/** Archive d'une « copie physique » minimale : un dossier avec `backup_label`, comme pg_basebackup en produit. */
function copiePhysique(label: string | undefined): Uint8Array {
  const d = mkdtempSync(join(tmpdir(), 'h1-copie-'));
  try {
    mkdirSync(join(d, 'base'));
    writeFileSync(join(d, 'PG_VERSION'), '18\n');
    if (label !== undefined) writeFileSync(join(d, 'backup_label'), label);
    return new Uint8Array(execFileSync('tar', ['-cf', '-', '-C', d, '.']));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}
const etiquette = (segment: string): string =>
  `START WAL LOCATION: 0/5000028 (file ${segment})\nCHECKPOINT LOCATION: 0/5000060\nBACKUP METHOD: streamed\nBACKUP FROM: primary\nSTART TIME: 2027-07-01 10:00:00 UTC\nLABEL: essai\n`;
const sourcePhysique = (octetsCopie: Uint8Array): SourceSujet => ({
  lister: () => Promise.resolve([{ nature: 'base-physique', nom: 'g4' } satisfies ElementRef]),
  exporter: () => Promise.resolve(octetsCopie),
  restaurer: () => Promise.resolve(),
});

describe('BAK-02 (c) — la chaîne de journaux commence au segment de la copie physique', () => {
  const t = new Date('2027-07-01T10:00:00.000Z');
  const SEG = (n: number): string => `0000000100000000${n.toString(16).toUpperCase().padStart(8, '0')}`;
  it('BAK-02 : le segment de départ est lu de backup_label et inscrit au catalogue ; une copie sans étiquette est un échec', async () => {
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    const sujet = `application:${id}` as const;
    sources.parSujet.set(sujet, sourcePhysique(copiePhysique(etiquette(SEG(5)))));
    const s = await sauvegarder(moteur(t), sujet, { declencheur: 'manuelle', auteur: 'essai' });
    expect(
      (await lignes('SELECT journal_debut FROM elements_sauvegarde WHERE sauvegarde_id = $1', [s.id]))[0]?.[
        'journal_debut'
      ],
    ).toBe(SEG(5));
    const id2 = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    sources.parSujet.set(`application:${id2}`, sourcePhysique(copiePhysique(undefined)));
    await expect(
      sauvegarder(moteur(t), `application:${id2}`, { declencheur: 'manuelle', auteur: 'essai' }),
    ).rejects.toMatchObject({
      code: 'BACKUP_FAILED',
    });
    expect(
      (await lignes('SELECT erreur_code FROM sauvegardes WHERE sujet = $1', [`application:${id2}`]))[0]?.[
        'erreur_code'
      ],
    ).toBe('BACKUP_COPIE_ILLISIBLE');
  });

  /** Copie réelle (objets chiffrés par age) et journaux inscrits au catalogue, les segments fournis seulement. */
  async function banc(grappe: string, segments: readonly number[]): Promise<{ id: string; instant: Date }> {
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    const sujet = `application:${id}` as const;
    const copie = copiePhysique(etiquette(SEG(5)));
    sources.parSujet.set(sujet, {
      lister: () => Promise.resolve([{ nature: 'base-physique', nom: grappe } satisfies ElementRef]),
      exporter: () => Promise.resolve(copie),
      restaurer: () => Promise.resolve(),
    });
    const base = new Date(t.getTime() + Math.floor(Math.random() * 1000) * 1000);
    await sauvegarder(moteur(base), sujet, { declencheur: 'manuelle', auteur: 'essai' });
    for (const n of segments) {
      const clair = octets(`WAL-${grappe}-${String(n)}`);
      const chiffre = await new ChiffreurAge().chiffrer(clair, cles.destinataire);
      const cle = `journaux/${grappe}/${SEG(n)}.age`;
      depot.objets.set(cle, chiffre);
      await pool.query(
        `INSERT INTO journaux_archives (grappe, segment, produit_le, archive_le, cle_depot, taille_chiffree, sha256_clair, sha256_chiffre)
         VALUES ($1, $2, $3, now(), $4, $5, $6, $7)`,
        [
          grappe,
          SEG(n),
          new Date(base.getTime() + (n - 4) * 60_000),
          cle,
          chiffre.length,
          sha256(clair),
          sha256(chiffre),
        ],
      );
    }
    return { id, instant: new Date(base.getTime() + (Math.max(...segments) - 4) * 60_000) };
  }
  const pitr = (id: string, grappe: string, instant: Date): Promise<unknown> =>
    restaurerAInstant(
      moteur(new Date(t.getTime() + 3600_000), { recuperation: { recuperer: () => Promise.resolve(octets('dump')) } }),
      { applicationId: id, grappe, baseDeDonnees: 'x', instant, cible: { lieu: 'origine' }, auteur: 'essai' },
    );

  it('BAK-02 : un premier segment manquant (la chaîne commence après le segment de la copie) refuse la restauration', async () => {
    const { id, instant } = await banc('g4a', [6, 7, 8]);
    await expect(pitr(id, 'g4a', instant)).rejects.toMatchObject({
      code: 'RESTORE_POINT_UNAVAILABLE',
      message: expect.stringContaining('début') as string,
    });
  });

  it('BAK-02 : la chaîne complète, du segment de départ jusqu’à l’instant, est acceptée', async () => {
    const { id, instant } = await banc('g4b', [5, 6, 7]);
    const r = (await pitr(id, 'g4b', instant)) as { segments: number };
    expect(r.segments).toBe(3);
  });

  it('BAK-02 : un trou au milieu de la chaîne reste refusé', async () => {
    const { id, instant } = await banc('g4c', [5, 7]);
    await expect(pitr(id, 'g4c', instant)).rejects.toMatchObject({
      code: 'RESTORE_POINT_UNAVAILABLE',
      message: expect.stringContaining('discontinus') as string,
    });
  });

  it('BAK-02 : une copie sans segment de départ inscrit (sauvegarde ancienne) est refusée, jamais approchée', async () => {
    const { id, instant } = await banc('g4d', [5, 6]);
    await proprietaire.query("UPDATE elements_sauvegarde SET journal_debut = NULL WHERE nom = 'g4d'");
    await expect(pitr(id, 'g4d', instant)).rejects.toMatchObject({ code: 'RESTORE_POINT_UNAVAILABLE' });
  });
});

describe('BAK-08 (a) — configuration de la supervision, inventaire et tableaux de bord', () => {
  const dossiers = mkdtempSync(join(tmpdir(), 'h1-bak08a-'));
  afterAll(() => {
    rmSync(dossiers, { recursive: true, force: true });
  });
  it('BAK-08 : règles, Alertmanager, Alloy, Loki, observateur et inventaire du dépôt sont sauvegardés et se restaurent à l’identique', async () => {
    const racine = join(dossiers, 'depot');
    mkdirSync(join(racine, 'infra'), { recursive: true });
    execFileSync('cp', ['-r', join(R, 'infra/supervision'), join(racine, 'infra/supervision')]);
    execFileSync('cp', ['-r', join(R, 'infra/materiel'), join(racine, 'infra/materiel')]);
    const tableaux = join(dossiers, 'tableaux');
    mkdirSync(tableaux);
    writeFileSync(join(tableaux, 'noeuds.json'), '{"titre":"noeuds"}');
    const m = moteur(new Date('2027-08-01T10:00:00.000Z'), { sujetsPlateforme: ['supervision'] });
    sources.parSujet.set('plateforme:supervision', sourcePour(sourceSupervision(racine, tableaux)));
    const s = await sauvegarder(m, 'plateforme:supervision', { declencheur: 'automatique', auteur: 'essai' });
    expect([...s.elements].sort()).toEqual(['inventaire', 'supervision', 'tableaux-de-bord']);
    const inv = readFileSync(join(racine, 'infra/materiel/inventaire.yaml'));
    const regles = readFileSync(join(racine, 'infra/supervision/prometheus/regles/alertes.yml'));
    rmSync(join(racine, 'infra/materiel'), { recursive: true });
    rmSync(join(racine, 'infra/supervision/prometheus/regles'), { recursive: true });
    rmSync(join(tableaux, 'noeuds.json'));
    await restaurer(m, { sauvegardeId: s.id, cible: { lieu: 'origine' }, auteur: 'essai' });
    expect(readFileSync(join(racine, 'infra/materiel/inventaire.yaml')).equals(inv)).toBe(true);
    expect(readFileSync(join(racine, 'infra/supervision/prometheus/regles/alertes.yml')).equals(regles)).toBe(true);
    expect(readFileSync(join(tableaux, 'noeuds.json'), 'utf8')).toBe('{"titre":"noeuds"}');
  });
  it('BAK-08 : sans dossier de tableaux de bord (Grafana non déployé), seuls règles et inventaire sont couverts — écart explicite, pas silencieux', () => {
    const sans = sourceSupervision(join(dossiers, 'depot'));
    expect(sans.lister().map((e) => e.nom)).toEqual(['supervision', 'inventaire']);
  });
});
