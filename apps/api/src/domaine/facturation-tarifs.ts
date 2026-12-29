import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import { RESSOURCES, UNITE_DE, type Ressource, type Taxe } from './facturation-montants.js';
import type { Contexte } from './organisations.js';

/**
 * FIN-01, FIN-02 — paramètres de facturation, plans tarifaires par classe de service (§8.5) et séries de numérotation.
 * Rien n'a de valeur par défaut : devise, décimales, taxes, mentions, échéance, délais de relance et prix sont fournis
 * par le MOA (JUR-12, JUR-03) ; sans eux, aucune facture n'est émise. Une version publiée ne change plus : on publie
 * la suivante (déclencheurs de la base).
 */
export type Classe = 'statique' | 'bronze' | 'argent' | 'or';
export const CLASSES: readonly Classe[] = ['statique', 'bronze', 'argent', 'or'];

export interface Parametres {
  readonly version: number;
  readonly devise: string;
  readonly decimales: number;
  readonly taxes: readonly Taxe[];
  readonly mentions: readonly string[];
  readonly echeanceJours: number;
  readonly rappelJours: number;
  readonly preavisJours: number;
  readonly limitationJours: number;
  readonly suspensionJours: number;
  readonly suppressionJours: number;
  readonly effetLe: Date;
}
export type NouveauxParametres = Omit<Parametres, 'version' | 'effetLe'> & { readonly effetLe?: Date };

const invalide = (chemin: string, message: string): ErreurMetier =>
  new ErreurMetier('VALIDATION_FAILED', 400, 'corps de requête invalide', [{ chemin, code: 'INVALID_VALUE', message }]);
const entier = (v: unknown, chemin: string, min: number, max: number): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
    throw invalide(chemin, `entier entre ${String(min)} et ${String(max)}`);
  return v;
};
const texte = (v: unknown, chemin: string, max: number): string => {
  if (typeof v !== 'string' || v.length < 1 || v.length > max) throw invalide(chemin, `texte de 1 à ${String(max)}`);
  return v;
};

/** Valide la forme d'un corps de paramètres (la base revalide : CHECK, ordre des délais). */
export function validerParametres(corps: unknown): NouveauxParametres {
  if (typeof corps !== 'object' || corps === null) throw invalide('/', 'objet attendu');
  const o = corps as Record<string, unknown>;
  const permis = [
    'devise',
    'decimales',
    'taxes',
    'mentions',
    'echeanceJours',
    'rappelJours',
    'preavisJours',
    'limitationJours',
    'suspensionJours',
    'suppressionJours',
    'effetLe',
  ];
  for (const k of Object.keys(o)) if (!permis.includes(k)) throw invalide(`/${k}`, 'champ inconnu');
  if (typeof o['devise'] !== 'string' || !/^[A-Z]{3}$/.test(o['devise'])) throw invalide('/devise', 'code à 3 lettres');
  if (!Array.isArray(o['taxes']) || o['taxes'].length > 10) throw invalide('/taxes', 'liste de 10 taxes au plus');
  const codes = new Set<string>();
  const taxes = o['taxes'].map((t: unknown, i): Taxe => {
    const x = (typeof t === 'object' && t !== null ? t : {}) as Record<string, unknown>;
    const code = x['code'];
    if (typeof code !== 'string' || !/^[A-Z0-9_]{1,16}$/.test(code) || codes.has(code))
      throw invalide(`/taxes/${String(i)}/code`, 'code unique en majuscules');
    codes.add(code);
    return {
      code,
      libelle: texte(x['libelle'], `/taxes/${String(i)}/libelle`, 100),
      taux_pb: entier(x['taux_pb'], `/taxes/${String(i)}/taux_pb`, 0, 10_000),
    };
  });
  if (!Array.isArray(o['mentions']) || o['mentions'].length > 20) throw invalide('/mentions', '20 mentions au plus');
  const mentions = o['mentions'].map((m, i) => texte(m, `/mentions/${String(i)}`, 500));
  const effet = o['effetLe'];
  if (effet !== undefined && (typeof effet !== 'string' || Number.isNaN(Date.parse(effet))))
    throw invalide('/effetLe', 'horodatage ISO 8601');
  return {
    devise: o['devise'],
    decimales: entier(o['decimales'], '/decimales', 0, 3),
    taxes,
    mentions,
    echeanceJours: entier(o['echeanceJours'], '/echeanceJours', 0, 365),
    rappelJours: entier(o['rappelJours'], '/rappelJours', 0, 365),
    preavisJours: entier(o['preavisJours'], '/preavisJours', 0, 365),
    limitationJours: entier(o['limitationJours'], '/limitationJours', 0, 365),
    suspensionJours: entier(o['suspensionJours'], '/suspensionJours', 0, 365),
    suppressionJours: entier(o['suppressionJours'], '/suppressionJours', 1, 3650),
    ...(typeof effet === 'string' ? { effetLe: new Date(effet) } : {}),
  };
}

interface LigneParametres {
  version: number;
  devise: string;
  decimales: number;
  taxes: Taxe[];
  mentions: string[];
  echeance_jours: number;
  rappel_jours: number;
  preavis_jours: number;
  limitation_jours: number;
  suspension_jours: number;
  suppression_jours: number;
  effet_le: Date;
}
const enParametres = (l: LigneParametres): Parametres => ({
  version: l.version,
  devise: l.devise,
  decimales: l.decimales,
  taxes: l.taxes,
  mentions: l.mentions,
  echeanceJours: l.echeance_jours,
  rappelJours: l.rappel_jours,
  preavisJours: l.preavis_jours,
  limitationJours: l.limitation_jours,
  suspensionJours: l.suspension_jours,
  suppressionJours: l.suppression_jours,
  effetLe: l.effet_le,
});
const COLONNES_PARAMETRES = `version, devise, decimales::int AS decimales, taxes, mentions, echeance_jours::int AS echeance_jours,
  rappel_jours::int AS rappel_jours, preavis_jours::int AS preavis_jours, limitation_jours::int AS limitation_jours,
  suspension_jours::int AS suspension_jours, suppression_jours, effet_le`;

/** Paramètres en vigueur à `instant` (la plus haute version dont l'effet est atteint) ; `null` : non configuré. */
export async function parametresEnVigueur(
  c: Client | pg.Pool,
  instant: Date,
  versionMax?: number,
): Promise<Parametres | null> {
  const r = await c.query<LigneParametres>(
    `SELECT ${COLONNES_PARAMETRES} FROM parametres_facturation
      WHERE effet_le <= $1 AND ($2::int IS NULL OR version <= $2) ORDER BY version DESC LIMIT 1`,
    [instant, versionMax ?? null],
  );
  const l = r.rows[0];
  return l === undefined ? null : enParametres(l);
}

export async function listerParametres(c: Client | pg.Pool): Promise<Parametres[]> {
  const r = await c.query<LigneParametres>(
    `SELECT ${COLONNES_PARAMETRES} FROM parametres_facturation ORDER BY version DESC`,
  );
  return r.rows.map(enParametres);
}

const verrou = (c: Client, nom: string): Promise<unknown> =>
  c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [nom]);

/**
 * Publie la version suivante des paramètres. Changer la devise ou les décimales après une première facture est refusé
 * (les montants déjà émis seraient lus autrement) : une nouvelle série et un nouveau MOA-décision seraient nécessaires.
 */
export async function publierParametres(
  c: Client,
  x: Contexte,
  p: NouveauxParametres,
  maintenant: Date,
): Promise<Parametres> {
  await verrou(c, 'facturation:parametres');
  const precedent = await c.query<{ version: number; devise: string; decimales: number }>(
    'SELECT version, devise, decimales::int AS decimales FROM parametres_facturation ORDER BY version DESC LIMIT 1',
  );
  const avant = precedent.rows[0];
  if (avant !== undefined && (avant.devise !== p.devise || avant.decimales !== p.decimales)) {
    const emises = await c.query('SELECT 1 FROM factures LIMIT 1');
    if (emises.rowCount !== 0)
      throw new ErreurMetier(
        'BILLING_CURRENCY_LOCKED',
        409,
        'la devise et les décimales ne changent plus après la première facture (décision du MOA requise)',
      );
  }
  const version = (avant?.version ?? 0) + 1;
  const effet = p.effetLe ?? maintenant;
  if (p.suspensionJours < p.limitationJours || p.limitationJours < p.preavisJours || p.preavisJours < p.rappelJours)
    throw invalide('/rappelJours', 'ordre attendu : rappel ≤ préavis ≤ limitation ≤ suspension');
  await c.query(
    `INSERT INTO parametres_facturation (version, devise, decimales, taxes, mentions, echeance_jours, rappel_jours,
       preavis_jours, limitation_jours, suspension_jours, suppression_jours, cree_par, effet_le)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      version,
      p.devise,
      p.decimales,
      JSON.stringify(p.taxes),
      JSON.stringify(p.mentions),
      p.echeanceJours,
      p.rappelJours,
      p.preavisJours,
      p.limitationJours,
      p.suspensionJours,
      p.suppressionJours,
      x.auteur,
      effet,
    ],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'facturation.parametres.publier',
    ressource: `facturation/parametres/${String(version)}`,
    apres: { ...p, version },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { ...p, version, effetLe: effet };
}

/* ───────────────────────────── Plans tarifaires ───────────────────────────── */

export interface Plan {
  readonly id: string;
  readonly classe: Classe;
  readonly version: number;
  readonly libelle: string;
  readonly effetLe: Date;
  readonly prix: Readonly<Record<Ressource, number>>;
}
export interface NouveauPlan {
  readonly classe: Classe;
  readonly libelle: string;
  readonly effetLe?: Date;
  /** Millionièmes d'unité monétaire par unité de facturation ; les cinq ressources sont obligatoires. */
  readonly prix: Readonly<Record<Ressource, number>>;
}

export function validerPlan(corps: unknown): NouveauPlan {
  if (typeof corps !== 'object' || corps === null) throw invalide('/', 'objet attendu');
  const o = corps as Record<string, unknown>;
  for (const k of Object.keys(o))
    if (!['classe', 'libelle', 'effetLe', 'prix'].includes(k)) throw invalide(`/${k}`, 'champ inconnu');
  const classe = o['classe'];
  if (typeof classe !== 'string' || !(CLASSES as readonly string[]).includes(classe))
    throw invalide('/classe', CLASSES.join(', '));
  const prixBrut = (typeof o['prix'] === 'object' && o['prix'] !== null ? o['prix'] : {}) as Record<string, unknown>;
  for (const k of Object.keys(prixBrut))
    if (!(RESSOURCES as readonly string[]).includes(k)) throw invalide(`/prix/${k}`, 'ressource inconnue');
  const prix = {} as Record<Ressource, number>;
  for (const r of RESSOURCES) prix[r] = entier(prixBrut[r], `/prix/${r}`, 0, 1_000_000_000_000);
  const effet = o['effetLe'];
  if (effet !== undefined && (typeof effet !== 'string' || Number.isNaN(Date.parse(effet))))
    throw invalide('/effetLe', 'horodatage ISO 8601');
  return {
    classe: classe as Classe,
    libelle: texte(o['libelle'], '/libelle', 200),
    prix,
    ...(typeof effet === 'string' ? { effetLe: new Date(effet) } : {}),
  };
}

const COLONNES_PLAN = `p.id, p.classe, p.version, p.libelle, p.effet_le,
  jsonb_object_agg(x.ressource, x.prix_micro::text) AS prix`;
interface LignePlan {
  id: string;
  classe: Classe;
  version: number;
  libelle: string;
  effet_le: Date;
  prix: Record<Ressource, string>;
}
const enPlan = (l: LignePlan): Plan => ({
  id: l.id,
  classe: l.classe,
  version: l.version,
  libelle: l.libelle,
  effetLe: l.effet_le,
  prix: Object.fromEntries(RESSOURCES.map((r) => [r, Number(l.prix[r])])) as Record<Ressource, number>,
});

/**
 * Publie la version suivante du plan d'une classe. Une version future (effetLe > maintenant) se prépare ; une version
 * antidatée est refusée, sauf la toute première d'une classe (mise en service) : les périodes déjà facturées ne
 * changent jamais de tarif, et les factures émises gardent de toute façon leur propre copie des prix.
 */
export async function publierPlan(c: Client, x: Contexte, p: NouveauPlan, maintenant: Date): Promise<Plan> {
  await verrou(c, `facturation:plan:${p.classe}`);
  const precedent = await c.query<{ version: number; effet_le: Date }>(
    'SELECT version, effet_le FROM plans_tarifaires WHERE classe = $1 ORDER BY version DESC LIMIT 1',
    [p.classe],
  );
  const avant = precedent.rows[0];
  const effet = p.effetLe ?? maintenant;
  if (avant !== undefined) {
    if (effet.getTime() < maintenant.getTime() - 60_000)
      throw new ErreurMetier('BILLING_PLAN_BACKDATED', 409, 'un nouveau plan ne prend pas effet dans le passé');
    if (effet.getTime() <= avant.effet_le.getTime())
      throw new ErreurMetier('BILLING_PLAN_ORDER', 409, 'le plan doit prendre effet après le précédent');
  }
  const version = (avant?.version ?? 0) + 1;
  const ins = await c.query<{ id: string }>(
    'INSERT INTO plans_tarifaires (classe, version, libelle, effet_le, cree_par) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [p.classe, version, p.libelle, effet, x.auteur],
  );
  const id = ins.rows[0]?.id ?? '';
  for (const r of RESSOURCES)
    await c.query('INSERT INTO plans_tarifaires_prix (plan_id, ressource, unite, prix_micro) VALUES ($1, $2, $3, $4)', [
      id,
      r,
      UNITE_DE[r],
      p.prix[r],
    ]);
  await auditer(c, {
    auteur: x.auteur,
    action: 'facturation.plan.publier',
    ressource: `facturation/plan/${p.classe}/${String(version)}`,
    apres: { classe: p.classe, version, libelle: p.libelle, effetLe: effet.toISOString(), prix: p.prix },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { id, classe: p.classe, version, libelle: p.libelle, effetLe: effet, prix: p.prix };
}

/** Plan de la classe en vigueur à `instant` (la plus haute version dont l'effet est atteint) ; `null` : aucun. */
export async function planEnVigueur(c: Client | pg.Pool, classe: Classe, instant: Date): Promise<Plan | null> {
  const r = await c.query<LignePlan>(
    `SELECT ${COLONNES_PLAN} FROM plans_tarifaires p JOIN plans_tarifaires_prix x ON x.plan_id = p.id
      WHERE p.classe = $1 AND p.effet_le <= $2 GROUP BY p.id ORDER BY p.version DESC LIMIT 1`,
    [classe, instant],
  );
  const l = r.rows[0];
  return l === undefined ? null : enPlan(l);
}

export async function listerPlans(c: Client | pg.Pool, classe?: Classe): Promise<Plan[]> {
  const r = await c.query<LignePlan>(
    `SELECT ${COLONNES_PLAN} FROM plans_tarifaires p JOIN plans_tarifaires_prix x ON x.plan_id = p.id
      WHERE ($1::text IS NULL OR p.classe = $1) GROUP BY p.id ORDER BY p.classe, p.version DESC`,
    [classe ?? null],
  );
  return r.rows.map(enPlan);
}

/* ───────────────────────────── Séries de numérotation ───────────────────────────── */

export interface Serie {
  readonly code: string;
  readonly type: 'facture' | 'avoir';
  readonly region: string;
  readonly prefixe: string;
  readonly largeur: number;
  readonly dernier: number;
}
export function validerSerie(corps: unknown): Omit<Serie, 'dernier'> {
  if (typeof corps !== 'object' || corps === null) throw invalide('/', 'objet attendu');
  const o = corps as Record<string, unknown>;
  for (const k of Object.keys(o))
    if (!['code', 'type', 'region', 'prefixe', 'largeur'].includes(k)) throw invalide(`/${k}`, 'champ inconnu');
  const { code, type, region, prefixe } = o;
  if (typeof code !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(code))
    throw invalide('/code', 'identifiant de série');
  if (type !== 'facture' && type !== 'avoir') throw invalide('/type', 'facture ou avoir');
  if (typeof region !== 'string' || !/^[a-z0-9-]{1,63}$/.test(region)) throw invalide('/region', 'région');
  if (typeof prefixe !== 'string' || !/^[A-Z0-9][A-Z0-9-]{0,23}$/.test(prefixe)) throw invalide('/prefixe', 'préfixe');
  return { code, type, region, prefixe, largeur: entier(o['largeur'], '/largeur', 4, 12) };
}

export async function creerSerie(c: Client, x: Contexte, s: Omit<Serie, 'dernier'>): Promise<Serie> {
  await c
    .query(
      'INSERT INTO series_numerotation (code, type, region, prefixe, largeur, cree_par) VALUES ($1, $2, $3, $4, $5, $6)',
      [s.code, s.type, s.region, s.prefixe, s.largeur, x.auteur],
    )
    .catch((e: unknown) => {
      const k = (e as { constraint?: string }).constraint ?? '';
      if (k === 'series_numerotation_pkey' || k === 'series_numerotation_unicite')
        throw new ErreurMetier(
          'BILLING_SERIES_EXISTS',
          409,
          'une série de ce code, ou de ce type pour cette région, existe',
        );
      throw e;
    });
  await auditer(c, {
    auteur: x.auteur,
    action: 'facturation.serie.creer',
    ressource: `facturation/serie/${s.code}`,
    apres: s,
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { ...s, dernier: 0 };
}

export async function listerSeries(c: Client | pg.Pool): Promise<Serie[]> {
  const r = await c.query<Omit<Serie, 'dernier'> & { dernier: string; largeur: number }>(
    'SELECT code, type, region, prefixe, largeur::int AS largeur, dernier::text FROM series_numerotation ORDER BY code',
  );
  return r.rows.map((l) => ({ ...l, dernier: Number(l.dernier) }));
}

/** Code de la série du type donné pour la région LOCALE de cette grappe (E-35), ou `null` : facturation suspendue. */
export async function serieLocale(c: Client | pg.Pool, type: 'facture' | 'avoir'): Promise<string | null> {
  const r = await c.query<{ code: string }>(
    'SELECT code FROM series_numerotation WHERE type = $1 AND region = region_locale()',
    [type],
  );
  return r.rows[0]?.code ?? null;
}

export interface VerificationSerie {
  readonly serie: string;
  readonly documents: number;
  readonly dernier: number;
  readonly doublons: number;
  readonly trous: number[];
  readonly sansTrou: boolean;
}

/**
 * Preuve de la continuité d'une série : les numéros émis sont exactement 1..dernier, sans doublon ni trou.
 * Lecture indépendante du compteur : on compte les documents réellement présents.
 */
export async function verifierSerie(c: Client | pg.Pool, code: string): Promise<VerificationSerie> {
  const s = await c.query<{ type: 'facture' | 'avoir'; dernier: string }>(
    'SELECT type, dernier::text FROM series_numerotation WHERE code = $1',
    [code],
  );
  const ligne = s.rows[0];
  if (ligne === undefined) throw new ErreurMetier('BILLING_SERIES_NOT_FOUND', 404, 'série introuvable');
  const table = ligne.type === 'facture' ? 'factures' : 'avoirs';
  const r = await c.query<{ numero: string }>(`SELECT numero::text FROM ${table} WHERE serie = $1 ORDER BY numero`, [
    code,
  ]);
  const numeros = r.rows.map((l) => Number(l.numero));
  const dernier = Number(ligne.dernier);
  const vus = new Set<number>();
  let doublons = 0;
  for (const n of numeros) {
    if (vus.has(n)) doublons++;
    vus.add(n);
  }
  const trous: number[] = [];
  for (let n = 1; n <= Math.max(dernier, ...numeros, 0); n++) if (!vus.has(n)) trous.push(n);
  return {
    serie: code,
    documents: numeros.length,
    dernier,
    doublons,
    trous,
    sansTrou: doublons === 0 && trous.length === 0 && numeros.length === dernier,
  };
}
