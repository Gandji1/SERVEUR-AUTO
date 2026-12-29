/**
 * APP-03, APP-05, SEC-13 — DÉPÔT MULTIPARTIE REPRENABLE d'un paquet de sources ou d'un export de base (décision de
 * l'utilisateur du 2026-12-29, à signer par le MOA : « on charge le code, ça prend le code »). Aucune limite fonctionnelle
 * de taille : 5 Gio, 10 Gio et plus passent ; le garde-fou est le quota de disque de l'organisation (limites-depot.ts).
 *
 *  1. `demanderDepotSources` : l'organisation annonce nature, format, taille et SHA-256 ; le serveur découpe en PARTS
 *     (au moins 5 Mio, jamais plus de 10 000), ouvre l'envoi multipartie dans la QUARANTAINE (`q/sources/<org>/<sha256>`)
 *     et enregistre la demande. Rejouée pour le même contenu, elle rend la MÊME ligne : c'est la REPRISE.
 *  2. `urlsDeParts` : une URL présignée par part, signée à la demande (taille de la part SIGNÉE, durée de 15 minutes au
 *     plus) ; une part se renvoie sans toucher aux autres. `lireDepotSources` dit quelles parts sont déjà déposées.
 *  3. `declarerParts` : le client déclare numéro, taille et somme SHA-256 de chaque part ; le serveur compare au stockage.
 *  4. `finaliserDepotSources` : TOUTES les parts doivent être présentes, à la bonne taille ; sinon refus qui les nomme. Rien
 *     n'est assemblé avec une part manquante.
 *  5. `verifierDepotSources` : l'objet est relu EN FLUX (jamais en mémoire) : somme SHA-256 totale et par part, structure
 *     (paquet-sources.ts : mêmes contrôles pour zip, tar, tar.gz), antivirus en flux (analyse-flux.ts). Refus consigné et
 *     rejoué à l'identique ; antivirus indisponible : 503, aucun état modifié (reprenable).
 *  6. la LIAISON à un déploiement est dans paire-code-base.ts et construction-sources.ts.
 *
 * Limite assumée : une part corrompue n'est connue qu'à la vérification (somme par part) ; le refus indique le numéro de la
 * part en cause (`refus.partie`) mais l'envoi est alors à redemander. NON VÉRIFIÉ : l'envoi des parts contre un Garage de
 * production (dépôt `tests/sources/depot-garage-reel.test.ts` : Garage réel à une instance, sur ce poste).
 */
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { visiteurAntivirus, type AnalyseurFlux, FENETRE_ANALYSE_DEFAUT } from './analyse-flux.js';
import { ErreurMetier } from './erreurs.js';
import { limitesEffectives, taillePart, type LimitesDemandees, type ReglagesDepot } from './limites-depot.js';
import type { Contexte } from './organisations.js';
import {
  validerPaquet,
  type FormatPaquet,
  type InventairePaquet,
  type SourceAlea,
  tropGrand,
} from './paquet-sources.js';
import { verifierBase, type InventaireBase } from './base-import.js';
import type { LimitesArchive } from './source-deploiement.js';
import { EXPIRATION_PRESIGNEE_MAX_S } from './urls-presignees.js';

export type NatureDepot = 'code' | 'base';
export type FormatDepot = FormatPaquet | 'sql' | 'sql.gz' | 'dump';
export const FORMATS_CODE: readonly FormatDepot[] = ['zip', 'tar', 'tar.gz'];
export const FORMATS_BASE: readonly FormatDepot[] = ['sql', 'sql.gz', 'dump', 'zip', 'tar', 'tar.gz'];
export type EtatDepotSources = 'DEMANDE' | 'ENVOYE' | 'VERIFIE' | 'REFUSE' | 'LIE' | 'ABANDONNE';
export type CodeRefusSources =
  | 'ARCHIVE_INVALID'
  | 'ARCHIVE_TOO_LARGE'
  | 'ARCHIVE_BOMB'
  | 'ARCHIVE_INFECTED'
  | 'CHECKSUM_MISMATCH'
  | 'BASE_REFUSED'
  | 'SOURCE_REFUSED';
const CODES_REFUS: ReadonlySet<string> = new Set<CodeRefusSources>([
  'ARCHIVE_INVALID',
  'ARCHIVE_TOO_LARGE',
  'ARCHIVE_BOMB',
  'ARCHIVE_INFECTED',
  'CHECKSUM_MISMATCH',
  'BASE_REFUSED',
  'SOURCE_REFUSED',
]);

export interface PartDeposee {
  readonly numero: number;
  readonly taille: number;
  readonly etag: string;
}

/** Stockage objet de la quarantaine : envoi multipartie, lecture par plages (infra/stockage-sources-s3.ts). */
export interface StockageSources {
  creer(cle: string): Promise<string>;
  /** URL présignée d'envoi de la part (taille SIGNÉE). */
  urlPart(cle: string, uploadId: string, numero: number, taille: number, expireS: number, maintenant: Date): string;
  parties(cle: string, uploadId: string): Promise<readonly PartDeposee[]>;
  completer(cle: string, uploadId: string, parties: readonly PartDeposee[]): Promise<void>;
  abandonner(cle: string, uploadId: string): Promise<void>;
  taille(cle: string): Promise<number | null>;
  source(cle: string): Promise<SourceAlea>;
  supprimer(cle: string): Promise<void>;
  /** URL présignée de lecture (Job de construction ou d'import : sans secret, courte durée). */
  urlLecture(cle: string, expireS: number, maintenant: Date): string;
}

export interface PorteDepots {
  readonly stockage: StockageSources;
  readonly reglages: ReglagesDepot;
  readonly analyseur?: AnalyseurFlux;
  readonly fenetreAnalyse?: number;
}

interface LigneDepot {
  id: string;
  organisation_id: string;
  nature: NatureDepot;
  format: FormatDepot;
  sha256: string;
  taille: string;
  partie_octets: string;
  parties: number;
  cle: string;
  upload_id: string | null;
  parts_sha256: Record<string, string>;
  limites: LimitesDemandees;
  etat: EtatDepotSources;
  refus_code: CodeRefusSources | null;
  refus_partie: number | null;
  inventaire: (InventairePaquet | InventaireBase) | null;
  application_id: string | null;
  image_depot: string | null;
  image_empreinte: string | null;
  demande_le: Date;
  expire_le: Date;
  envoye_le: Date | null;
  verifie_le: Date | null;
  lie_le: Date | null;
}
const COLONNES = `id, organisation_id, nature, format, sha256, taille, partie_octets, parties, cle, upload_id, parts_sha256,
  limites, etat, refus_code, refus_partie, inventaire, application_id, image_depot, image_empreinte, demande_le, expire_le,
  envoye_le, verifie_le, lie_le`;
export type LigneDepotSources = LigneDepot;

export interface VueDepotSources {
  readonly id: string;
  readonly nature: NatureDepot;
  readonly format: FormatDepot;
  readonly sha256: string;
  readonly taille: number;
  readonly partieOctets: number;
  readonly parties: number;
  readonly etat: EtatDepotSources | 'EXPIRE';
  readonly expireLe: string;
  /** Numéros des parts déjà déposées (état DEMANDE seulement) : sert à REPRENDRE un envoi interrompu. */
  readonly partiesDeposees?: readonly number[];
  readonly refus?: { readonly code: CodeRefusSources; readonly partie?: number };
  readonly inventaire?: InventairePaquet | InventaireBase;
  readonly applicationId?: string;
  readonly image?: { readonly depot: string; readonly empreinte: string };
}

export const vueDepotSources = (l: LigneDepot, maintenant: Date, deposees?: readonly number[]): VueDepotSources => ({
  id: l.id,
  nature: l.nature,
  format: l.format,
  sha256: l.sha256,
  taille: Number(l.taille),
  partieOctets: Number(l.partie_octets),
  parties: l.parties,
  etat: l.etat === 'DEMANDE' && l.expire_le.getTime() <= maintenant.getTime() ? 'EXPIRE' : l.etat,
  expireLe: l.expire_le.toISOString(),
  ...(deposees !== undefined ? { partiesDeposees: deposees } : {}),
  ...(l.refus_code !== null
    ? { refus: { code: l.refus_code, ...(l.refus_partie !== null ? { partie: l.refus_partie } : {}) } }
    : {}),
  ...(l.inventaire !== null ? { inventaire: l.inventaire } : {}),
  ...(l.application_id !== null ? { applicationId: l.application_id } : {}),
  ...(l.image_depot !== null && l.image_empreinte !== null
    ? { image: { depot: l.image_depot, empreinte: l.image_empreinte } }
    : {}),
});

const introuvable = (): ErreurMetier => new ErreurMetier('NOT_FOUND', 404, 'ressource introuvable');
const refusStocke = (code: CodeRefusSources): ErreurMetier =>
  new ErreurMetier(
    code,
    code === 'ARCHIVE_TOO_LARGE' ? 413 : 422,
    'APP-03, SEC-13 : dépôt refusé au contrôle ; rien n’est publié (redemander un dépôt pour en envoyer un autre)',
  );

/** Taille de la part `numero` (1..parties) : la dernière porte le reste. */
export function taillePartNumero(taille: number, partie: number, parties: number, numero: number): number {
  return numero < parties ? partie : taille - (parties - 1) * partie;
}

export interface DemandeDepotSources {
  readonly organisationId: string;
  readonly nature: NatureDepot;
  readonly format: FormatDepot;
  readonly sha256: string;
  readonly taille: number;
  readonly limites?: LimitesDemandees;
  readonly applicationId?: string;
  readonly maintenant: Date;
  /** Quota de disque de l'organisation pour ses dépôts conservés (octets). */
  readonly quotaOctets: number;
}

/** Dépôts conservés (octets) : tout ce qui occupe la quarantaine ou sert une version. */
async function octetsConserves(c: Client, organisationId: string, sauf: string): Promise<number> {
  const r = await c.query<{ n: string | null }>(
    `SELECT sum(taille) AS n FROM depots_sources
      WHERE organisation_id = $1 AND etat IN ('DEMANDE', 'ENVOYE', 'VERIFIE', 'LIE') AND sha256 <> $2`,
    [organisationId, sauf],
  );
  return Number(r.rows[0]?.n ?? 0);
}

export async function demanderDepotSources(
  c: Client,
  x: Contexte,
  p: PorteDepots,
  d: DemandeDepotSources,
): Promise<VueDepotSources> {
  const org = await c.query<{ etat: string }>('SELECT etat FROM organisations WHERE id = $1 AND supprime_le IS NULL', [
    d.organisationId,
  ]);
  if (org.rows[0]?.etat !== 'ACTIVE')
    throw new ErreurMetier('ORGANIZATION_SUSPENDED', 403, 'ADM-08 : organisation suspendue ou inconnue');
  if (!(d.nature === 'code' ? FORMATS_CODE : FORMATS_BASE).includes(d.format))
    throw new ErreurMetier(
      'SOURCE_FORMAT_INVALID',
      422,
      `APP-03 : format « ${d.format} » non admis pour un dépôt de ${d.nature === 'code' ? 'code (zip, tar, tar.gz)' : 'base (sql, sql.gz, dump, zip, tar, tar.gz)'}`,
    );
  if (!/^[0-9a-f]{64}$/.test(d.sha256) || !Number.isSafeInteger(d.taille) || d.taille <= 0)
    throw new ErreurMetier(
      'SOURCE_INVALID',
      422,
      'APP-03 : empreinte SHA-256 (64 hexadécimaux) et taille positive exigées',
    );
  const limites = limitesEffectives(p.reglages, d.limites);
  if (d.taille > limites.tailleMax)
    throw new ErreurMetier(
      'ARCHIVE_TOO_LARGE',
      413,
      `APP-03 : dépôt plus grand que la limite admise (${String(limites.tailleMax)} octets ; réglable : SOUVERAIN_DEPOT_TAILLE_MAX_OCTETS)`,
    );
  // Sérialise les demandes d'une même organisation : le quota ne se contourne pas en parallèle.
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended('depots-sources:' || $1::text, 0))", [d.organisationId]);
  if (d.applicationId !== undefined) {
    const a = await c.query('SELECT 1 FROM applications WHERE id = $1 AND organisation_id = $2', [
      d.applicationId,
      d.organisationId,
    ]);
    if (a.rowCount === 0) throw introuvable();
  }
  const existant = await c.query<LigneDepot>(
    `SELECT ${COLONNES} FROM depots_sources WHERE organisation_id = $1 AND nature = $2 AND sha256 = $3 FOR UPDATE`,
    [d.organisationId, d.nature, d.sha256],
  );
  const ex = existant.rows[0];
  // REPRISE : le même contenu déjà demandé et encore utile rend la même ligne (envoi en cours, assemblé, vérifié, lié).
  if (ex !== undefined && ex.etat !== 'REFUSE' && ex.etat !== 'ABANDONNE' && Number(ex.taille) === d.taille) {
    if (ex.etat === 'DEMANDE' && ex.expire_le.getTime() > d.maintenant.getTime())
      return vueDepotSources(ex, d.maintenant);
    if (ex.etat !== 'DEMANDE') return vueDepotSources(ex, d.maintenant);
  }
  const conserve = await octetsConserves(c, d.organisationId, d.sha256);
  if (conserve + d.taille > d.quotaOctets)
    throw new ErreurMetier(
      'ORGANIZATION_DISK_QUOTA',
      413,
      `APP-16 : quota de disque de l’organisation dépassé (${String(conserve)} octets conservés + ${String(d.taille)} demandés > ${String(d.quotaOctets)})`,
    );
  const partie = taillePart(p.reglages, d.taille);
  const parties = Math.ceil(d.taille / partie);
  const cle = `q/sources/${d.organisationId}/${d.sha256}`;
  // Un ancien envoi (refusé, abandonné, échu) est abandonné avant d'en ouvrir un autre pour la même clé.
  if (ex?.upload_id) await p.stockage.abandonner(ex.cle, ex.upload_id).catch(() => undefined);
  if (ex !== undefined) await p.stockage.supprimer(ex.cle).catch(() => undefined);
  const uploadId = await p.stockage.creer(cle);
  const expire = new Date(d.maintenant.getTime() + p.reglages.retentionH * 3_600_000);
  const r = await c.query<LigneDepot>(
    `INSERT INTO depots_sources (organisation_id, nature, format, sha256, taille, partie_octets, parties, cle, upload_id,
        limites, demande_le, expire_le, application_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (organisation_id, nature, sha256) DO UPDATE SET format = $3, taille = $5, partie_octets = $6, parties = $7,
       upload_id = $9, parts_sha256 = '{}'::jsonb, limites = $10, etat = 'DEMANDE', refus_code = NULL, refus_partie = NULL,
       inventaire = NULL, image_depot = NULL, image_empreinte = NULL, demande_le = $11, expire_le = $12, application_id = $13,
       envoye_le = NULL, verifie_le = NULL, lie_le = NULL
     RETURNING ${COLONNES}`,
    [
      d.organisationId,
      d.nature,
      d.format,
      d.sha256,
      d.taille,
      partie,
      parties,
      cle,
      uploadId,
      JSON.stringify(d.limites ?? {}),
      d.maintenant,
      expire,
      d.applicationId ?? null,
    ],
  );
  const l = r.rows[0];
  if (l === undefined) throw new Error('demande de dépôt non enregistrée');
  await auditer(c, {
    auteur: x.auteur,
    action: 'depot.sources.demander',
    ressource: `depot-sources:${l.id}`,
    apres: { nature: d.nature, format: d.format, sha256: d.sha256, taille: d.taille, parties },
    ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
  });
  return vueDepotSources(l, d.maintenant);
}

export async function lireLigneDepot(pool: pg.Pool | Client, organisationId: string, id: string): Promise<LigneDepot> {
  const r = await pool.query<LigneDepot>(
    `SELECT ${COLONNES} FROM depots_sources WHERE id = $1 AND organisation_id = $2`,
    [id, organisationId],
  );
  const l = r.rows[0];
  if (l === undefined) throw introuvable();
  return l;
}

/** Lecture d'un dépôt ; en cours d'envoi, dit quelles parts sont déjà déposées (reprise). */
export async function lireDepotSources(
  pool: pg.Pool,
  p: PorteDepots,
  organisationId: string,
  id: string,
  maintenant: Date,
): Promise<VueDepotSources> {
  const l = await lireLigneDepot(pool, organisationId, id);
  if (l.etat === 'DEMANDE' && l.upload_id !== null) {
    const deposees = await p.stockage.parties(l.cle, l.upload_id);
    return vueDepotSources(
      l,
      maintenant,
      deposees.map((x) => x.numero).sort((a, b) => a - b),
    );
  }
  return vueDepotSources(l, maintenant);
}

export interface UrlPart {
  readonly numero: number;
  readonly taille: number;
  readonly url: string;
}
export const URLS_PAR_APPEL_MAX = 200;

/** URL présignées des parts demandées (signées ici, jamais conservées) : tant que la demande est ouverte. */
export async function urlsDeParts(
  pool: pg.Pool,
  p: PorteDepots,
  organisationId: string,
  id: string,
  numeros: readonly number[],
  maintenant: Date,
): Promise<UrlPart[]> {
  const l = await lireLigneDepot(pool, organisationId, id);
  if (l.etat !== 'DEMANDE' || l.upload_id === null)
    throw new ErreurMetier('SOURCE_NOT_OPEN', 409, `APP-03 : le dépôt est à l’état ${l.etat} ; plus de part à envoyer`);
  if (l.expire_le.getTime() <= maintenant.getTime())
    throw new ErreurMetier(
      'SOURCE_UPLOAD_EXPIRED',
      410,
      'APP-03 : la demande de dépôt est échue ; redemander un dépôt',
    );
  if (numeros.length === 0 || numeros.length > URLS_PAR_APPEL_MAX)
    throw new ErreurMetier('SOURCE_INVALID', 422, `APP-03 : entre 1 et ${String(URLS_PAR_APPEL_MAX)} parts par appel`);
  const taille = Number(l.taille);
  const partie = Number(l.partie_octets);
  return [...new Set(numeros)].map((n) => {
    if (!Number.isInteger(n) || n < 1 || n > l.parties)
      throw new ErreurMetier('SOURCE_INVALID', 422, `APP-03 : part ${String(n)} hors de 1..${String(l.parties)}`);
    const t = taillePartNumero(taille, partie, l.parties, n);
    return {
      numero: n,
      taille: t,
      url: p.stockage.urlPart(l.cle, l.upload_id as string, n, t, EXPIRATION_PRESIGNEE_MAX_S, maintenant),
    };
  });
}

export interface PartDeclaree {
  readonly numero: number;
  readonly taille: number;
  readonly sha256?: string;
  readonly etag?: string;
}

/**
 * Le client DÉCLARE les parts qu'il a envoyées (numéro, taille, SHA-256). Chaque déclaration est contrôlée contre le
 * plan (taille attendue) et contre le stockage (part présente, même taille, même etag si fourni). Les sommes déclarées
 * sont conservées : la vérification les relit en flux.
 */
export async function declarerParts(
  pool: pg.Pool,
  p: PorteDepots,
  x: Contexte,
  organisationId: string,
  id: string,
  parts: readonly PartDeclaree[],
): Promise<{ declarees: number; manquantes: number[] }> {
  const l = await lireLigneDepot(pool, organisationId, id);
  if (l.etat !== 'DEMANDE' || l.upload_id === null)
    throw new ErreurMetier(
      'SOURCE_NOT_OPEN',
      409,
      `APP-03 : le dépôt est à l’état ${l.etat} ; plus de part à déclarer`,
    );
  const taille = Number(l.taille);
  const partie = Number(l.partie_octets);
  const deposees = new Map((await p.stockage.parties(l.cle, l.upload_id)).map((q) => [q.numero, q]));
  const sommes: Record<string, string> = { ...l.parts_sha256 };
  const manquantes: number[] = [];
  for (const q of parts) {
    if (!Number.isInteger(q.numero) || q.numero < 1 || q.numero > l.parties)
      throw new ErreurMetier(
        'SOURCE_INVALID',
        422,
        `APP-03 : part ${String(q.numero)} hors de 1..${String(l.parties)}`,
      );
    const attendue = taillePartNumero(taille, partie, l.parties, q.numero);
    if (q.taille !== attendue)
      throw new ErreurMetier(
        'PART_SIZE_MISMATCH',
        422,
        `APP-03 : la part ${String(q.numero)} doit faire ${String(attendue)} octets (déclarée : ${String(q.taille)})`,
      );
    if (q.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(q.sha256))
      throw new ErreurMetier('SOURCE_INVALID', 422, `APP-03 : somme SHA-256 de la part ${String(q.numero)} invalide`);
    const d = deposees.get(q.numero);
    if (d === undefined) {
      manquantes.push(q.numero);
      continue;
    }
    if (d.taille !== attendue)
      throw new ErreurMetier(
        'PART_SIZE_MISMATCH',
        422,
        `APP-03 : la part ${String(q.numero)} déposée fait ${String(d.taille)} octets au lieu de ${String(attendue)}`,
      );
    if (q.etag !== undefined && q.etag.replaceAll('"', '') !== d.etag.replaceAll('"', ''))
      throw new ErreurMetier(
        'PART_ETAG_MISMATCH',
        422,
        `APP-03 : la part ${String(q.numero)} n’est pas celle que vous avez envoyée`,
      );
    if (q.sha256 !== undefined) sommes[String(q.numero)] = q.sha256;
  }
  await transaction(pool, async (c) => {
    await c.query('UPDATE depots_sources SET parts_sha256 = $3 WHERE id = $1 AND organisation_id = $2', [
      l.id,
      organisationId,
      JSON.stringify(sommes),
    ]);
    await auditer(c, {
      auteur: x.auteur,
      action: 'depot.sources.declarer_parts',
      ressource: `depot-sources:${l.id}`,
      apres: { parts: parts.length, manquantes: manquantes.length },
      ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
    });
  });
  return { declarees: parts.length - manquantes.length, manquantes };
}

/**
 * Assemble les parts. Refus (422 PARTS_MISSING) tant qu'une part manque ou n'a pas la taille du plan : rien n'est assemblé
 * « à moitié ». Rejouable : un dépôt déjà assemblé est rendu tel quel ; un assemblage fait mais non consigné (arrêt avant
 * l'écriture) est reconnu à la taille de l'objet.
 */
export async function finaliserDepotSources(
  pool: pg.Pool,
  p: PorteDepots,
  x: Contexte,
  organisationId: string,
  id: string,
  maintenant: Date,
): Promise<VueDepotSources> {
  const l = await lireLigneDepot(pool, organisationId, id);
  if (l.etat !== 'DEMANDE') return vueDepotSources(l, maintenant);
  if (l.upload_id === null) throw new ErreurMetier('SOURCE_NOT_OPEN', 409, 'APP-03 : aucun envoi ouvert');
  const taille = Number(l.taille);
  const partie = Number(l.partie_octets);
  const consigner = async (): Promise<VueDepotSources> =>
    transaction(pool, async (c) => {
      const r = await c.query<LigneDepot>(
        `UPDATE depots_sources SET etat = 'ENVOYE', envoye_le = $3, expire_le = GREATEST(expire_le, $3::timestamptz + interval '1 day')
          WHERE id = $1 AND organisation_id = $2 AND etat = 'DEMANDE' RETURNING ${COLONNES}`,
        [l.id, organisationId, maintenant],
      );
      const n = r.rows[0] ?? (await lireLigneDepot(c, organisationId, id));
      await auditer(c, {
        auteur: x.auteur,
        action: 'depot.sources.finaliser',
        ressource: `depot-sources:${l.id}`,
        apres: { sha256: l.sha256, taille, parties: l.parties },
        ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
      });
      return vueDepotSources(n, maintenant);
    });
  let deposees: readonly PartDeposee[];
  try {
    deposees = await p.stockage.parties(l.cle, l.upload_id);
  } catch (e) {
    // L'envoi n'existe plus côté stockage : peut-être déjà assemblé par un appel précédent interrompu.
    if ((await p.stockage.taille(l.cle)) === taille) return consigner();
    throw e;
  }
  const par = new Map(deposees.map((q) => [q.numero, q]));
  const manquantes: number[] = [];
  const fausses: number[] = [];
  for (let n = 1; n <= l.parties; n++) {
    const q = par.get(n);
    if (q === undefined) manquantes.push(n);
    else if (q.taille !== taillePartNumero(taille, partie, l.parties, n)) fausses.push(n);
  }
  if (manquantes.length > 0 || fausses.length > 0)
    throw new ErreurMetier(
      'PARTS_MISSING',
      422,
      `APP-03 : assemblage refusé ; parts manquantes : [${manquantes.slice(0, 50).join(', ')}]${manquantes.length > 50 ? '…' : ''} ; parts de mauvaise taille : [${fausses.slice(0, 50).join(', ')}]. Renvoyer ces parts puis finaliser de nouveau.`,
    );
  await p.stockage.completer(
    l.cle,
    l.upload_id,
    [...par.values()].sort((a, b) => a.numero - b.numero),
  );
  if ((await p.stockage.taille(l.cle)) !== taille) {
    await p.stockage.supprimer(l.cle);
    throw new ErreurMetier(
      'ARCHIVE_INVALID',
      422,
      'APP-03 : la taille assemblée n’est pas celle annoncée ; redemander un dépôt',
    );
  }
  return consigner();
}

async function consignerResultat(
  pool: pg.Pool,
  x: Contexte,
  l: LigneDepot,
  maintenant: Date,
  r: { refus: CodeRefusSources; partie?: number } | { inventaire: InventairePaquet | InventaireBase },
): Promise<LigneDepot> {
  return transaction(pool, async (c) => {
    const n =
      'refus' in r
        ? await c.query<LigneDepot>(
            `UPDATE depots_sources SET etat = 'REFUSE', refus_code = $3, refus_partie = $4, inventaire = NULL, verifie_le = $5
              WHERE id = $1 AND organisation_id = $2 RETURNING ${COLONNES}`,
            [l.id, l.organisation_id, r.refus, r.partie ?? null, maintenant],
          )
        : await c.query<LigneDepot>(
            `UPDATE depots_sources SET etat = 'VERIFIE', refus_code = NULL, refus_partie = NULL, inventaire = $3, verifie_le = $4
              WHERE id = $1 AND organisation_id = $2 AND etat IN ('ENVOYE', 'VERIFIE') RETURNING ${COLONNES}`,
            [l.id, l.organisation_id, JSON.stringify(r.inventaire), maintenant],
          );
    const ligne = n.rows[0];
    if (ligne === undefined) throw introuvable();
    await auditer(c, {
      auteur: x.auteur,
      action: 'refus' in r ? 'depot.sources.refuser' : 'depot.sources.verifier',
      ressource: `depot-sources:${l.id}`,
      apres: 'refus' in r ? { sha256: l.sha256, refus: r.refus } : { sha256: l.sha256, inventaire: r.inventaire },
      ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
    });
    return ligne;
  });
}

/**
 * SOMME EN FLUX : relit l'objet d'un trait ; somme totale et sommes des parts déclarées. Rend la somme totale et le
 * premier numéro de part dont la somme diffère de la déclaration (`undefined` si toutes concordent).
 */
export async function sommesEnFlux(
  src: SourceAlea,
  partie: number,
  declarees: Readonly<Record<string, string>>,
): Promise<{ sha256: string; partieFausse?: number }> {
  const total = createHash('sha256');
  let courante = createHash('sha256');
  let numero = 1;
  let dansPart = 0;
  let fausse: number | undefined;
  const clore = (): void => {
    const attendu = declarees[String(numero)];
    if (attendu !== undefined && fausse === undefined && courante.digest('hex') !== attendu) fausse = numero;
    numero++;
    dansPart = 0;
    courante = createHash('sha256');
  };
  for await (const m of src.flux(0, src.taille)) {
    total.update(m);
    let reste = Buffer.from(m.buffer, m.byteOffset, m.byteLength);
    while (reste.length > 0) {
      const place = partie - dansPart;
      const bout = reste.subarray(0, place);
      courante.update(bout);
      dansPart += bout.length;
      reste = reste.subarray(bout.length);
      if (dansPart === partie) clore();
    }
  }
  if (dansPart > 0) clore();
  return { sha256: total.digest('hex'), ...(fausse !== undefined ? { partieFausse: fausse } : {}) };
}

/**
 * Vérifie l'objet assemblé EN FLUX : somme (totale et par part), structure, antivirus. Rejouable : un dépôt déjà vérifié
 * ou refusé rend son état. Antivirus indisponible : 503, rien n'est consigné.
 */
export async function verifierDepotSources(
  pool: pg.Pool,
  p: PorteDepots,
  x: Contexte,
  organisationId: string,
  id: string,
  maintenant: Date,
): Promise<VueDepotSources> {
  const l = await lireLigneDepot(pool, organisationId, id);
  if (l.refus_code !== null && CODES_REFUS.has(l.refus_code)) throw refusStocke(l.refus_code);
  if (l.etat === 'VERIFIE' || l.etat === 'LIE') return vueDepotSources(l, maintenant);
  if (l.etat === 'DEMANDE')
    throw new ErreurMetier(
      'SOURCE_NOT_ASSEMBLED',
      409,
      'APP-03 : le dépôt n’est pas finalisé (envoyer les parts puis finaliser)',
    );
  if (l.etat !== 'ENVOYE') throw new ErreurMetier('SOURCE_NOT_OPEN', 409, `APP-03 : le dépôt est à l’état ${l.etat}`);
  const limites: LimitesArchive = limitesEffectives(p.reglages, l.limites);
  const refuser = async (code: CodeRefusSources, partie?: number): Promise<never> => {
    await p.stockage.supprimer(l.cle).catch(() => undefined);
    await consignerResultat(pool, x, l, maintenant, { refus: code, ...(partie !== undefined ? { partie } : {}) });
    throw refusStocke(code);
  };
  const taille = await p.stockage.taille(l.cle);
  if (taille === null) throw new ErreurMetier('ARCHIVE_NOT_UPLOADED', 422, 'APP-03 : objet absent de la quarantaine');
  if (taille !== Number(l.taille)) return refuser('ARCHIVE_INVALID');
  const src = await p.stockage.source(l.cle);
  // 1. Somme SHA-256 en flux (jamais l'objet en mémoire).
  const s = await sommesEnFlux(src, Number(l.partie_octets), l.parts_sha256);
  if (s.partieFausse !== undefined) return refuser('CHECKSUM_MISMATCH', s.partieFausse);
  if (s.sha256 !== l.sha256) return refuser('CHECKSUM_MISMATCH');
  // 2. Structure et antivirus, toujours en flux.
  const av = visiteurAntivirus(p.analyseur, p.fenetreAnalyse ?? FENETRE_ANALYSE_DEFAUT);
  try {
    const inventaire =
      l.nature === 'code' || (['zip', 'tar', 'tar.gz'] as FormatDepot[]).includes(l.format)
        ? await validerPaquet(src, l.format as FormatPaquet, { limites, visiteur: (chemin) => av(chemin) })
        : await verifierBase(src, l.format as 'sql' | 'sql.gz' | 'dump', { limites, visiteur: av });
    const n = await consignerResultat(pool, x, l, maintenant, { inventaire });
    return vueDepotSources(n, maintenant);
  } catch (e) {
    if (e instanceof ErreurMetier && e.code === 'ANTIVIRUS_UNAVAILABLE') throw e;
    if (e instanceof ErreurMetier && CODES_REFUS.has(e.code)) return refuser(e.code as CodeRefusSources);
    if (e instanceof ErreurMetier && e.code === 'BASE_REFUSED') return refuser('BASE_REFUSED');
    throw e;
  }
}

/** Abandon par le client : l'envoi est annulé côté stockage, rien n'est conservé. */
export async function abandonnerDepotSources(
  pool: pg.Pool,
  p: PorteDepots,
  x: Contexte,
  organisationId: string,
  id: string,
  maintenant: Date,
): Promise<VueDepotSources> {
  const l = await lireLigneDepot(pool, organisationId, id);
  if (l.etat === 'LIE')
    throw new ErreurMetier('SOURCE_LINKED', 409, 'APP-06 : ce dépôt sert une version déployée ; il ne s’abandonne pas');
  if (l.etat === 'ABANDONNE') return vueDepotSources(l, maintenant);
  if (l.upload_id !== null && l.etat === 'DEMANDE')
    await p.stockage.abandonner(l.cle, l.upload_id).catch(() => undefined);
  await p.stockage.supprimer(l.cle).catch(() => undefined);
  return transaction(pool, async (c) => {
    const r = await c.query<LigneDepot>(
      `UPDATE depots_sources SET etat = 'ABANDONNE', upload_id = NULL WHERE id = $1 AND organisation_id = $2 RETURNING ${COLONNES}`,
      [l.id, organisationId],
    );
    await auditer(c, {
      auteur: x.auteur,
      action: 'depot.sources.abandonner',
      ressource: `depot-sources:${l.id}`,
      apres: { sha256: l.sha256 },
      ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
    });
    return vueDepotSources(r.rows[0] ?? l, maintenant);
  });
}

/** Purge des dépôts échus et non liés : envois abandonnés côté stockage, objets supprimés, lignes retirées. */
export async function purgerDepotsSources(
  pool: pg.Pool,
  p: PorteDepots,
  organisationId: string,
  maintenant: Date,
): Promise<number> {
  const r = await pool.query<{ id: string; cle: string; upload_id: string | null }>(
    `SELECT id, cle, upload_id FROM depots_sources
      WHERE organisation_id = $1 AND expire_le < $2 AND etat <> 'LIE'`,
    [organisationId, maintenant],
  );
  for (const l of r.rows) {
    if (l.upload_id !== null) await p.stockage.abandonner(l.cle, l.upload_id).catch(() => undefined);
    await p.stockage.supprimer(l.cle).catch(() => undefined);
    await pool.query("DELETE FROM depots_sources WHERE id = $1 AND etat <> 'LIE'", [l.id]);
  }
  return r.rows.length;
}

export { tropGrand };
