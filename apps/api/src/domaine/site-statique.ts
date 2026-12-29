/**
 * APP-03, APP-09, ADR-20 — service statique mutualisé. Une archive ZIP de site statique n'a ni pod, ni image :
 * ses fichiers sont déposés dans un compartiment Garage du locataire en mode « site web », servi par le service web
 * de Garage derrière une route de passerelle (Caddy) générée depuis le registre (passerelles.ts).
 *
 * Parcours (même ordre que les médias, envoi-presigne.ts) : QUARANTAINE (l'archive déposée par URL présignée n'est
 * jamais servie) → CONTRÔLE (validation de l'archive, noms, types, exécutables) → ANTIVIRUS (SEC-13, EXP-04 :
 * archive entière puis chaque fichier, refus par défaut) → PROMOTION (écriture dans le compartiment du site).
 * Aucun fichier n'est écrit dans le compartiment servi tant que TOUS les fichiers n'ont pas passé l'antivirus.
 */
import { createHash } from 'node:crypto';
import { injecterEnregistrement } from '@souverainnet/contracts';
import { analyserOuRefuser, type AnalyseurAntivirus } from './antivirus.js';
import { construireArchive } from './archive-zip.js';
import type { DepotObjets } from './depot-medias.js';
import type { AccesPresigne } from './envoi-presigne.js';
import { executable, typeReel } from './medias.js';
import { urlPresignee } from './urls-presignees.js';
import {
  lireArchiveZip,
  LIMITES_ARCHIVE_DEFAUT,
  type EntreeArchive,
  type LimitesArchive,
} from './source-deploiement.js';

/**
 * CSP posée par la passerelle sur chaque réponse d'un site statique (APP-18) : rien n'est chargé hors de l'origine du
 * site (ni police, ni script, ni image, ni cadre, ni connexion), ni script ou style en ligne.
 */
export const CSP_SITE_STATIQUE = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "media-src 'self'",
  "manifest-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** Types de contenu d'un site statique, par extension. Toute autre extension est refusée. */
export const TYPES_SITE: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  webmanifest: 'application/manifest+json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  woff: 'font/woff',
  mp4: 'video/mp4',
  webm: 'video/webm',
  pdf: 'application/pdf',
};

const MAGIQUE_IMAGE: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

export interface FichierSite {
  readonly chemin: string;
  readonly octets: Buffer;
  readonly type: string;
}

export type RefusSite =
  | { readonly code: 'SITE_VIDE' }
  | { readonly code: 'INDEX_ABSENT' }
  | { readonly code: 'FICHIER_CACHE'; readonly chemin: string }
  | { readonly code: 'TYPE_REFUSE'; readonly chemin: string }
  | { readonly code: 'TYPE_FAUX'; readonly chemin: string }
  | { readonly code: 'EXECUTABLE'; readonly chemin: string; readonly format: string }
  | { readonly code: 'VIRUS'; readonly chemin: string; readonly signature: string }
  | { readonly code: 'ANALYSE_INDISPONIBLE'; readonly raison: string };

const extensionDe = (chemin: string): string => /\.([A-Za-z0-9]+)$/.exec(chemin)?.[1]?.toLowerCase() ?? '';

/** Contrôle des fichiers d'une archive déjà validée (noms sûrs, tailles, CRC : source-deploiement.ts). */
export function controlerSite(entrees: readonly EntreeArchive[]): { fichiers: FichierSite[] } | { refus: RefusSite } {
  if (entrees.length === 0) return { refus: { code: 'SITE_VIDE' } };
  const fichiers: FichierSite[] = [];
  for (const e of entrees) {
    // Aucun fichier caché (.git, .env, .htaccess…) : ils ne sont jamais servis et trahissent un dépôt de travail.
    if (e.chemin.split('/').some((s) => s.startsWith('.')))
      return { refus: { code: 'FICHIER_CACHE', chemin: e.chemin } };
    const type = TYPES_SITE[extensionDe(e.chemin)];
    if (type === undefined) return { refus: { code: 'TYPE_REFUSE', chemin: e.chemin } };
    const exe = executable(e.octets);
    if (exe !== null) return { refus: { code: 'EXECUTABLE', chemin: e.chemin, format: exe } };
    const attendu = MAGIQUE_IMAGE[extensionDe(e.chemin)];
    if (attendu !== undefined && typeReel(e.octets) !== attendu)
      return { refus: { code: 'TYPE_FAUX', chemin: e.chemin } };
    fichiers.push({ chemin: e.chemin, octets: e.octets, type });
  }
  if (!fichiers.some((f) => f.chemin === 'index.html')) return { refus: { code: 'INDEX_ABSENT' } };
  return { fichiers };
}

/**
 * SEC-13 : analyse antivirus de l'archive entière, puis de chaque fichier décompressé (un virus dans une archive
 * compressée n'est pas toujours vu de l'extérieur). Refus par défaut : analyseur absent ou en panne = refus.
 * Rend `null` si TOUT est sain.
 */
export async function analyserSite(
  analyseur: AnalyseurAntivirus | undefined,
  archive: Uint8Array,
  fichiers: readonly FichierSite[],
): Promise<RefusSite | null> {
  const verifier = async (octets: Uint8Array, chemin: string): Promise<RefusSite | null> => {
    const r = await analyserOuRefuser(analyseur, octets);
    if (r.etat === 'infecte') return { code: 'VIRUS', chemin, signature: r.signature };
    if (r.etat === 'indisponible') return { code: 'ANALYSE_INDISPONIBLE', raison: r.raison };
    return null;
  };
  const a = await verifier(archive, '(archive)');
  if (a !== null) return a;
  for (const f of fichiers) {
    const r = await verifier(f.octets, f.chemin);
    if (r !== null) return r;
  }
  return null;
}

/** Inventaire d'un site : empreinte de la liste « sha256  chemin » triée (tient lieu de SBOM, APP-05). */
export function inventaireSite(fichiers: readonly FichierSite[]): { sha256: string; fichiers: number; octets: number } {
  const lignes = [...fichiers]
    .sort((a, b) => (a.chemin < b.chemin ? -1 : 1))
    .map((f) => `${createHash('sha256').update(f.octets).digest('hex')}  ${f.chemin}`);
  return {
    sha256: createHash('sha256').update(lignes.join('\n')).digest('hex'),
    fichiers: fichiers.length,
    octets: fichiers.reduce((n, f) => n + f.octets.length, 0),
  };
}

/** Port vers le service statique (Garage en mode site web). Toutes les opérations sont idempotentes (INV-07). */
export interface PorteSites {
  /** Crée le compartiment du site et sa clé propre, active le mode site web (index.html), pose le quota. */
  preparer(site: string, limiteOctets: number): Promise<void>;
  deposer(site: string, chemin: string, octets: Uint8Array, type: string): Promise<void>;
  lister(site: string): Promise<{ chemin: string; taille: number }[]>;
  lire(site: string, chemin: string): Promise<Uint8Array | null>;
  retirer(site: string, chemin: string): Promise<void>;
  /** Vide puis supprime le compartiment et sa clé. */
  detruire(site: string): Promise<void>;
  /** Adresse IP littérale et port du service web, et nom d'hôte à lui présenter pour ce site (E-14). */
  amont(site: string): Promise<{ amont: string; hote: string }>;
}

/** Nom du compartiment d'un site : « s-<identifiant technique> » (3 à 63 caractères, minuscules). */
export const compartimentDeSite = (id: string): string => `s-${id}`;

/**
 * PROMOTION : écrit tous les fichiers, retire ceux qui n'appartiennent plus au site, puis relit la liste et compare
 * les tailles. Une publication incomplète échoue (jamais « publié » à moitié, jamais « publié » sans relecture).
 */
export async function publierSite(
  sites: PorteSites,
  site: string,
  fichiers: readonly FichierSite[],
  limiteOctets: number = LIMITES_ARCHIVE_DEFAUT.totalMax,
): Promise<void> {
  await sites.preparer(site, limiteOctets);
  for (const f of fichiers) await sites.deposer(site, f.chemin, f.octets, f.type);
  const voulus = new Map(fichiers.map((f) => [f.chemin, f.octets.length]));
  for (const o of await sites.lister(site)) if (!voulus.has(o.chemin)) await sites.retirer(site, o.chemin);
  const presents = new Map((await sites.lister(site)).map((o) => [o.chemin, o.taille]));
  for (const [chemin, taille] of voulus)
    if (presents.get(chemin) !== taille) throw new Error(`publication incomplète : ${chemin}`);
  if (presents.size !== voulus.size) throw new Error('publication incomplète : fichiers en trop');
}

/**
 * Hors connexion au déploiement : avec l'option active, la plateforme ajoute elle-même l'enregistrement du service worker
 * dans chaque page HTML publiée (le site n'a aucun code à écrire) ; sans l'option, les pages sont publiées telles quelles.
 * L'inventaire (SBOM) reste celui des fichiers déposés.
 */
export function preparerFichiersSite(fichiers: readonly FichierSite[], horsConnexionActif: boolean): FichierSite[] {
  if (!horsConnexionActif) return [...fichiers];
  return fichiers.map((f) => {
    if (extensionDe(f.chemin) !== 'html') return f;
    const avant = f.octets.toString('utf8');
    const apres = injecterEnregistrement(avant, true);
    return apres === avant ? f : { ...f, octets: Buffer.from(apres, 'utf8') };
  });
}

/**
 * Change l'option d'un site DÉJÀ publié : réécrit seulement les pages HTML dont le contenu change (ajout ou retrait de la
 * balise, idempotent). Rend le nombre de pages réécrites.
 */
export async function appliquerEnregistrementSite(
  sites: PorteSites,
  site: string,
  actif: boolean,
): Promise<{ pages: number }> {
  let pages = 0;
  for (const o of await sites.lister(site)) {
    if (extensionDe(o.chemin) !== 'html') continue;
    const lu = await sites.lire(site, o.chemin);
    if (lu === null) continue;
    const avant = Buffer.from(lu).toString('utf8');
    const apres = injecterEnregistrement(avant, actif);
    if (apres === avant) continue;
    await sites.deposer(site, o.chemin, Buffer.from(apres, 'utf8'), TYPES_SITE['html'] ?? 'text/html; charset=utf-8');
    pages++;
  }
  return { pages };
}

/** Sauvegarde d'un site (APP-10) : archive déterministe du contenu servi, adressée par son empreinte. */
export async function sauvegarderSite(
  sites: PorteSites,
  depot: DepotObjets,
  site: string,
): Promise<{ id: string; sha256: string; fichiers: number }> {
  const liste = await sites.lister(site);
  if (liste.length === 0) throw new Error('site vide : rien à sauvegarder');
  const entrees: { chemin: string; octets: Uint8Array }[] = [];
  for (const o of liste) {
    const c = await sites.lire(site, o.chemin);
    if (c === null) throw new Error(`fichier disparu pendant la sauvegarde : ${o.chemin}`);
    entrees.push({ chemin: o.chemin, octets: c });
  }
  const zip = construireArchive(entrees);
  const sha256 = createHash('sha256').update(zip).digest('hex');
  const id = `${site}/${sha256}`;
  await depot.deposer(`sauvegardes/${id}.zip`, new Uint8Array(zip), 'application/zip');
  // Relecture : une sauvegarde n'est « faite » que si elle se relit à l'identique.
  const relu = await depot.lire(`sauvegardes/${id}.zip`);
  if (relu === null || createHash('sha256').update(relu).digest('hex') !== sha256)
    throw new Error('sauvegarde illisible après écriture');
  return { id, sha256, fichiers: liste.length };
}

/**
 * Restauration : la sauvegarde est relue, son empreinte vérifiée, l'archive RE-VALIDÉE, RE-CONTRÔLÉE et RE-ANALYSÉE
 * (une sauvegarde n'est pas plus digne de confiance qu'un envoi), puis publiée en remplaçant le contenu servi.
 */
export async function restaurerSite(
  sites: PorteSites,
  depot: DepotObjets,
  analyseur: AnalyseurAntivirus | undefined,
  site: string,
  id: string,
  limites: LimitesArchive = LIMITES_ARCHIVE_DEFAUT,
): Promise<{ fichiers: number } | { refus: RefusSite }> {
  const m = /^([a-z0-9][a-z0-9-]*)\/([0-9a-f]{64})$/.exec(id);
  if (m === null || m[1] !== site) throw new Error('identifiant de sauvegarde invalide ou d’un autre site');
  const zip = await depot.lire(`sauvegardes/${id}.zip`);
  if (zip === null) throw new Error('sauvegarde introuvable');
  const lu = lireArchiveZip(Buffer.from(zip), m[2] ?? '', limites);
  const c = controlerSite(lu.entrees);
  if ('refus' in c) return c;
  const a = await analyserSite(analyseur, zip, c.fichiers);
  if (a !== null) return { refus: a };
  await publierSite(sites, site, c.fichiers);
  return { fichiers: c.fichiers.length };
}

/**
 * URL présignée d'envoi de l'archive vers la QUARANTAINE (APP-03). Le type (application/zip) et la taille annoncée
 * sont SIGNÉS ; la signature ne prouve pas le contenu : l'archive n'est jamais servie, seulement contrôlée puis
 * promue (applications.ts). Clé de quarantaine : « q/archives/<sha256> ».
 */
export function urlEnvoiArchive(
  a: AccesPresigne,
  sha256: string,
  taille: number,
  limites = LIMITES_ARCHIVE_DEFAUT,
  maintenant?: Date,
): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new RangeError('empreinte SHA-256 attendue');
  if (!Number.isSafeInteger(taille) || taille <= 0 || taille > limites.tailleMax)
    throw new RangeError('taille d’archive invalide');
  return urlPresignee({
    methode: 'PUT',
    base: a.base,
    compartiment: a.compartimentQuarantaine,
    cle: `q/archives/${sha256}`,
    region: a.region,
    acces: a.cleQuarantaine,
    ...(a.expireS ? { expireS: a.expireS } : {}),
    ...(maintenant !== undefined ? { maintenant } : {}),
    entetes: { 'content-type': 'application/zip', 'content-length': String(taille) },
  });
}
