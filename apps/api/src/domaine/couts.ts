import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import { cellule } from './facturation-export.js';
import { formaterMontant } from './facturation-montants.js';
import { parametresEnVigueur } from './facturation-tarifs.js';
import type { Contexte } from './organisations.js';

/**
 * FIN-05 — modèle de coûts publié, coût par locataire, seuil de rentabilité, rapprochement avec les coûts réels.
 *
 * Un modèle (versionné, figé une fois publié) liste des coûts MENSUELS par catégorie (énergie, amortissement du
 * matériel, liaisons, personnel, pièces, audits), « fixes » ou « variables », et la grandeur mesurée qui les répartit
 * entre les locataires facturés du mois. Aucun montant n'est fourni par le code : ils viennent du MOA.
 *
 *  - coût d'un locataire = somme, par ligne du modèle, de sa part ; parts calculées en entiers, le reliquat de la
 *    division étant distribué au plus fort reste (la somme des parts égale EXACTEMENT le coût de la ligne) ;
 *  - seuil de rentabilité (nombre de locataires de recette moyenne identique) = coûts fixes / (recette moyenne par
 *    locataire − coût variable moyen par locataire), arrondi au locataire supérieur ; `null` si la marge unitaire est
 *    nulle ou négative (non atteignable avec ces tarifs) ou s'il n'y a aucune facture ;
 *  - rapprochement : pour chaque catégorie, coût réel SAISI (factures de fournisseurs, relevés) contre coût du modèle ;
 *    une catégorie sans saisie est « non saisie », jamais un zéro inventé. La comparaison avec des mesures de
 *    PRODUCTION reste à faire : non vérifié (aucune production avant l'installation).
 * Recette = factures du mois (hors taxes) moins avoirs. Valeurs d'arrondi et clés de répartition : décisions du MOA.
 */
export const CATEGORIES = ['energie', 'amortissement_materiel', 'liaisons', 'personnel', 'pieces', 'audits'] as const;
export type Categorie = (typeof CATEGORIES)[number];
export const CLES_REPARTITION = ['egale', 'processeur', 'memoire', 'stockage', 'trafic'] as const;
export type CleRepartition = (typeof CLES_REPARTITION)[number];

export interface LigneModele {
  readonly categorie: Categorie;
  readonly libelle: string;
  readonly montantMensuel: number;
  readonly nature: 'fixe' | 'variable';
  readonly cleRepartition: CleRepartition;
}
export interface ModeleCouts {
  readonly version: number;
  readonly effetMois: string;
  readonly devise: string;
  readonly libelle: string;
  readonly lignes: readonly LigneModele[];
}
export type NouveauModele = Omit<ModeleCouts, 'version'>;

const invalide = (chemin: string, message: string): ErreurMetier =>
  new ErreurMetier('VALIDATION_FAILED', 400, 'corps de requête invalide', [{ chemin, code: 'INVALID_VALUE', message }]);

const MOIS = /^\d{4}-(0[1-9]|1[0-2])$/;

export function validerModele(corps: unknown): NouveauModele {
  if (typeof corps !== 'object' || corps === null) throw invalide('/', 'objet attendu');
  const o = corps as Record<string, unknown>;
  for (const k of Object.keys(o))
    if (!['effetMois', 'devise', 'libelle', 'lignes'].includes(k)) throw invalide(`/${k}`, 'champ inconnu');
  if (typeof o['effetMois'] !== 'string' || !MOIS.test(o['effetMois'])) throw invalide('/effetMois', 'AAAA-MM');
  if (typeof o['devise'] !== 'string' || !/^[A-Z]{3}$/.test(o['devise'])) throw invalide('/devise', 'code à 3 lettres');
  if (typeof o['libelle'] !== 'string' || o['libelle'].length < 1 || o['libelle'].length > 200)
    throw invalide('/libelle', 'texte');
  if (!Array.isArray(o['lignes']) || o['lignes'].length < 1 || o['lignes'].length > 100)
    throw invalide('/lignes', '1 à 100 lignes');
  const lignes = o['lignes'].map((l: unknown, i): LigneModele => {
    const g = (typeof l === 'object' && l !== null ? l : {}) as Record<string, unknown>;
    const chemin = `/lignes/${String(i)}`;
    for (const k of Object.keys(g))
      if (!['categorie', 'libelle', 'montantMensuel', 'nature', 'cleRepartition'].includes(k))
        throw invalide(`${chemin}/${k}`, 'champ inconnu');
    if (typeof g['categorie'] !== 'string' || !(CATEGORIES as readonly string[]).includes(g['categorie']))
      throw invalide(`${chemin}/categorie`, CATEGORIES.join(', '));
    if (typeof g['libelle'] !== 'string' || g['libelle'].length < 1 || g['libelle'].length > 200)
      throw invalide(`${chemin}/libelle`, 'texte');
    if (
      typeof g['montantMensuel'] !== 'number' ||
      !Number.isSafeInteger(g['montantMensuel']) ||
      g['montantMensuel'] < 0
    )
      throw invalide(`${chemin}/montantMensuel`, 'entier ≥ 0 (plus petite unité de la devise)');
    if (g['nature'] !== 'fixe' && g['nature'] !== 'variable') throw invalide(`${chemin}/nature`, 'fixe ou variable');
    if (
      typeof g['cleRepartition'] !== 'string' ||
      !(CLES_REPARTITION as readonly string[]).includes(g['cleRepartition'])
    )
      throw invalide(`${chemin}/cleRepartition`, CLES_REPARTITION.join(', '));
    return {
      categorie: g['categorie'] as Categorie,
      libelle: g['libelle'],
      montantMensuel: g['montantMensuel'],
      nature: g['nature'],
      cleRepartition: g['cleRepartition'] as CleRepartition,
    };
  });
  return { effetMois: o['effetMois'], devise: o['devise'], libelle: o['libelle'], lignes };
}

const premierDuMois = (mois: string): string => `${mois}-01`;

export async function publierModele(c: Client, x: Contexte, m: NouveauModele, maintenant: Date): Promise<ModeleCouts> {
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended('facturation:modele-couts', 0))");
  const prec = await c.query<{ version: number; effet: string }>(
    "SELECT version, to_char(effet_mois, 'YYYY-MM') AS effet FROM modeles_couts ORDER BY version DESC LIMIT 1",
  );
  const avant = prec.rows[0];
  const courant = maintenant.toISOString().slice(0, 7);
  if (avant !== undefined) {
    if (m.effetMois < courant)
      throw new ErreurMetier('COST_MODEL_BACKDATED', 409, 'un nouveau modèle ne prend pas effet dans un mois passé');
    if (m.effetMois <= avant.effet)
      throw new ErreurMetier('COST_MODEL_ORDER', 409, 'le modèle doit prendre effet après le précédent');
  }
  const version = (avant?.version ?? 0) + 1;
  const r = await c.query<{ id: string }>(
    'INSERT INTO modeles_couts (version, effet_mois, devise, libelle, cree_par) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [version, premierDuMois(m.effetMois), m.devise, m.libelle, x.auteur],
  );
  const id = r.rows[0]?.id ?? '';
  let rang = 0;
  for (const l of m.lignes)
    await c.query(
      `INSERT INTO modeles_couts_lignes (modele_id, rang, categorie, libelle, montant_mensuel, nature, cle_repartition)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, ++rang, l.categorie, l.libelle, l.montantMensuel, l.nature, l.cleRepartition],
    );
  await auditer(c, {
    auteur: x.auteur,
    action: 'couts.modele.publier',
    ressource: `facturation/modele-couts/${String(version)}`,
    apres: { version, effetMois: m.effetMois, devise: m.devise, lignes: m.lignes.length },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { ...m, version };
}

interface LigneModeleBrute {
  version: number;
  effet: string;
  devise: string;
  libelle: string;
  lignes: {
    categorie: Categorie;
    libelle: string;
    montant_mensuel: string;
    nature: 'fixe' | 'variable';
    cle_repartition: CleRepartition;
  }[];
}
const enModele = (l: LigneModeleBrute): ModeleCouts => ({
  version: l.version,
  effetMois: l.effet,
  devise: l.devise,
  libelle: l.libelle,
  lignes: l.lignes.map((g) => ({
    categorie: g.categorie,
    libelle: g.libelle,
    montantMensuel: Number(g.montant_mensuel),
    nature: g.nature,
    cleRepartition: g.cle_repartition,
  })),
});
const REQUETE_MODELE = `SELECT m.version, to_char(m.effet_mois, 'YYYY-MM') AS effet, m.devise, m.libelle,
  (SELECT jsonb_agg(jsonb_build_object('categorie', l.categorie, 'libelle', l.libelle, 'montant_mensuel', l.montant_mensuel::text,
      'nature', l.nature, 'cle_repartition', l.cle_repartition) ORDER BY l.rang) FROM modeles_couts_lignes l WHERE l.modele_id = m.id) AS lignes
  FROM modeles_couts m`;

export async function modeleEnVigueur(c: Client | pg.Pool, mois: string): Promise<ModeleCouts | null> {
  const r = await c.query<LigneModeleBrute>(
    `${REQUETE_MODELE} WHERE m.effet_mois <= $1 ORDER BY m.version DESC LIMIT 1`,
    [premierDuMois(mois)],
  );
  const l = r.rows[0];
  return l === undefined ? null : enModele(l);
}
export async function listerModeles(c: Client | pg.Pool): Promise<ModeleCouts[]> {
  const r = await c.query<LigneModeleBrute>(`${REQUETE_MODELE} ORDER BY m.version DESC`);
  return r.rows.map(enModele);
}

/* ───────────────────────────── Coûts réels saisis ───────────────────────────── */

export interface NouveauCoutReel {
  readonly mois: string;
  readonly categorie: Categorie;
  readonly montant: number;
  readonly devise: string;
  readonly source: string;
}
export function validerCoutReel(corps: unknown): NouveauCoutReel {
  if (typeof corps !== 'object' || corps === null) throw invalide('/', 'objet attendu');
  const o = corps as Record<string, unknown>;
  for (const k of Object.keys(o))
    if (!['mois', 'categorie', 'montant', 'devise', 'source'].includes(k)) throw invalide(`/${k}`, 'champ inconnu');
  if (typeof o['mois'] !== 'string' || !MOIS.test(o['mois'])) throw invalide('/mois', 'AAAA-MM');
  if (typeof o['categorie'] !== 'string' || !(CATEGORIES as readonly string[]).includes(o['categorie']))
    throw invalide('/categorie', CATEGORIES.join(', '));
  if (typeof o['montant'] !== 'number' || !Number.isSafeInteger(o['montant']) || o['montant'] === 0)
    throw invalide('/montant', 'entier non nul');
  if (typeof o['devise'] !== 'string' || !/^[A-Z]{3}$/.test(o['devise'])) throw invalide('/devise', 'code à 3 lettres');
  if (typeof o['source'] !== 'string' || o['source'].length < 1 || o['source'].length > 200)
    throw invalide('/source', 'référence de la pièce justificative');
  return {
    mois: o['mois'],
    categorie: o['categorie'] as Categorie,
    montant: o['montant'],
    devise: o['devise'],
    source: o['source'],
  };
}
export async function saisirCoutReel(c: Client, x: Contexte, k: NouveauCoutReel): Promise<{ id: string }> {
  const r = await c
    .query<{ id: string }>(
      'INSERT INTO couts_reels (mois, categorie, montant, devise, source, saisi_par) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
      [premierDuMois(k.mois), k.categorie, k.montant, k.devise, k.source, x.auteur],
    )
    .catch((e: unknown) => {
      if ((e as { constraint?: string }).constraint === 'couts_reels_unicite')
        throw new ErreurMetier(
          'ACTUAL_COST_DUPLICATE',
          409,
          'cette pièce est déjà saisie pour ce mois et cette catégorie',
        );
      throw e;
    });
  const id = r.rows[0]?.id ?? '';
  await auditer(c, {
    auteur: x.auteur,
    action: 'couts.reel.saisir',
    ressource: `facturation/cout-reel/${id}`,
    apres: { mois: k.mois, categorie: k.categorie, montant: k.montant, source: k.source },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { id };
}

/* ───────────────────────────── Répartition et rapport mensuel ───────────────────────────── */

/** Répartit `total` au prorata de `poids` ; la somme des parts égale `total` exactement (plus fort reste, ordre stable). */
export function repartir(total: bigint, poids: readonly bigint[]): bigint[] {
  const somme = poids.reduce((s, p) => s + p, 0n);
  if (somme === 0n) throw new RangeError('somme de poids nulle');
  const parts = poids.map((p) => (total * p) / somme);
  let reste = total - parts.reduce((s, p) => s + p, 0n);
  const ordre = poids
    .map((p, i) => ({ i, r: (total * p) % somme }))
    .sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const { i } of ordre) {
    if (reste === 0n) break;
    parts[i] = (parts[i] ?? 0n) + 1n;
    reste -= 1n;
  }
  return parts;
}

export interface CoutLocataire {
  readonly organisationId: string;
  readonly identifiant: string;
  readonly revenuHt: number;
  readonly cout: number;
  readonly marge: number;
}
export interface EcartCategorie {
  readonly categorie: Categorie;
  readonly modele: number;
  /** `null` : aucun coût réel saisi pour cette catégorie ce mois-là (non saisi, pas zéro). */
  readonly reel: number | null;
  readonly ecart: number | null;
}
export interface RapportRentabilite {
  readonly mois: string;
  readonly devise: string;
  readonly decimales: number;
  readonly modele: { readonly version: number; readonly libelle: string };
  readonly locatairesFactures: number;
  readonly revenuHt: number;
  readonly coutsModele: number;
  readonly coutsFixes: number;
  readonly coutsVariables: number;
  readonly nonReparti: number;
  readonly marge: number;
  /** Nombre de locataires de recette moyenne identique qui couvrent les coûts, ou `null` (voir l'en-tête). */
  readonly seuilRentabilite: number | null;
  readonly parLocataire: readonly CoutLocataire[];
  readonly parCategorie: readonly EcartCategorie[];
}

export async function rapportRentabilite(pool: pg.Pool, mois: string): Promise<RapportRentabilite> {
  if (!MOIS.test(mois)) throw invalide('/mois', 'AAAA-MM');
  const debut = new Date(`${mois}-01T00:00:00Z`);
  const modele = await modeleEnVigueur(pool, mois);
  if (modele === null) throw new ErreurMetier('COST_MODEL_MISSING', 409, 'aucun modèle de coûts publié pour ce mois');
  const params = await parametresEnVigueur(pool, new Date());
  if (params === null) throw new ErreurMetier('BILLING_NOT_CONFIGURED', 409, 'paramètres de facturation non publiés');
  const { devise, decimales } = params;
  if (modele.devise !== devise)
    throw new ErreurMetier(
      'COST_MODEL_CURRENCY_MISMATCH',
      409,
      'la devise du modèle diffère de celle de la facturation',
    );

  // Recette nette par locataire facturé : factures du mois moins leurs avoirs (hors taxes).
  const rev = await pool.query<{ organisation_id: string; identifiant: string; ht: string }>(
    `SELECT f.organisation_id, o.identifiant,
            (f.total_ht - coalesce((SELECT sum(a.total_ht) FROM avoirs a WHERE a.facture_id = f.id), 0))::text AS ht
       FROM factures f JOIN organisations o ON o.id = f.organisation_id
      WHERE f.periode_debut = $1 ORDER BY f.organisation_id`,
    [debut],
  );
  const locataires = rev.rows;
  const usage = await pool.query<{ organisation_id: string; grandeur: string; poids: string }>(
    `SELECT r.organisation_id, l.grandeur, sum(CASE WHEN l.grandeur = 'trafic' THEN l.somme ELSE l.moyenne END)::text AS poids
       FROM releves_usage r JOIN releves_usage_lignes l ON l.releve_id = r.id
      WHERE r.periode_debut = $1 GROUP BY r.organisation_id, l.grandeur`,
    [debut],
  );
  const poidsDe = (org: string, cle: CleRepartition): bigint =>
    cle === 'egale'
      ? 1n
      : BigInt(usage.rows.find((u) => u.organisation_id === org && u.grandeur === cle)?.poids ?? '0');

  const couts = new Map<string, bigint>(locataires.map((l) => [l.organisation_id, 0n]));
  let nonReparti = 0n;
  let fixes = 0n;
  let variables = 0n;
  for (const l of modele.lignes) {
    const montant = BigInt(l.montantMensuel);
    if (l.nature === 'fixe') fixes += montant;
    else variables += montant;
    const poids = locataires.map((t) => poidsDe(t.organisation_id, l.cleRepartition));
    if (locataires.length === 0 || poids.every((p) => p === 0n)) {
      nonReparti += montant;
      continue;
    }
    repartir(montant, poids).forEach((part, i) => {
      const id = (locataires[i] as { organisation_id: string }).organisation_id;
      couts.set(id, (couts.get(id) ?? 0n) + part);
    });
  }
  const parLocataire: CoutLocataire[] = locataires.map((t) => {
    const cout = couts.get(t.organisation_id) ?? 0n;
    return {
      organisationId: t.organisation_id,
      identifiant: t.identifiant,
      revenuHt: Number(t.ht),
      cout: Number(cout),
      marge: Number(BigInt(t.ht) - cout),
    };
  });
  const revenu = locataires.reduce((s, t) => s + BigInt(t.ht), 0n);
  const n = BigInt(locataires.length);
  // Marge unitaire moyenne = (R − V) / n ; seuil = F / marge unitaire = ceil(F × n / (R − V)).
  const margeTotaleVariable = revenu - variables;
  const seuil =
    n === 0n || margeTotaleVariable <= 0n ? null : Number((fixes * n + margeTotaleVariable - 1n) / margeTotaleVariable);

  const reel = await pool.query<{ categorie: Categorie; total: string }>(
    'SELECT categorie, sum(montant)::text AS total FROM couts_reels WHERE mois = $1 GROUP BY categorie',
    [debut],
  );
  const parCategorie: EcartCategorie[] = CATEGORIES.map((categorie) => {
    const m = modele.lignes.filter((l) => l.categorie === categorie).reduce((s, l) => s + l.montantMensuel, 0);
    const r = reel.rows.find((x) => x.categorie === categorie);
    return {
      categorie,
      modele: m,
      reel: r === undefined ? null : Number(r.total),
      ecart: r === undefined ? null : Number(r.total) - m,
    };
  });
  const coutsModele = fixes + variables;
  return {
    mois,
    devise,
    decimales,
    modele: { version: modele.version, libelle: modele.libelle },
    locatairesFactures: locataires.length,
    revenuHt: Number(revenu),
    coutsModele: Number(coutsModele),
    coutsFixes: Number(fixes),
    coutsVariables: Number(variables),
    nonReparti: Number(nonReparti),
    marge: Number(revenu - coutsModele),
    seuilRentabilite: seuil,
    parLocataire,
    parCategorie,
  };
}

/** Rapport en CSV pour le MOA (FIN-06) : une ligne par locataire puis une par catégorie rapprochée. */
export function rapportEnCsv(r: RapportRentabilite): string {
  const f = (v: number): string => formaterMontant(v, r.decimales);
  const l = [
    'section,cle,revenu_ht,cout_modele,marge_ou_ecart,cout_reel,devise',
    ...r.parLocataire.map((t) =>
      ['locataire', cellule(t.identifiant), f(t.revenuHt), f(t.cout), f(t.marge), '', r.devise].join(','),
    ),
    ...r.parCategorie.map((c) =>
      [
        'categorie',
        c.categorie,
        '',
        f(c.modele),
        c.ecart === null ? '' : f(c.ecart),
        c.reel === null ? 'non_saisi' : f(c.reel),
        r.devise,
      ].join(','),
    ),
    ['total', r.mois, f(r.revenuHt), f(r.coutsModele), f(r.marge), '', r.devise].join(','),
  ];
  return `${l.join('\r\n')}\r\n`;
}
