import { createHash } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';
import { ErreurMetier } from './erreurs.js';

/**
 * APP-03 : les trois entrées d'un déploiement. Image OCI du registre interne : acceptée, désignée par son
 * empreinte. Archive ZIP d'un site statique : VALIDÉE seulement (empreinte, chemins, limites) — rien n'est
 * extrait sur le disque ici. Dépôt Git avec fichier de construction : REFUSÉ explicitement, non vérifié : le
 * constructeur isolé (APP-05) reste à décider par le MOA (ENG-11).
 */
export type SourceAnalysee =
  | { readonly type: 'image'; readonly reference: string; readonly depot: string; readonly empreinte: string }
  | { readonly type: 'archive'; readonly sha256: string };

/**
 * Dépôt OCI : segments séparés par « / », chacun fait de composants alphanumériques minuscules joints par « . »,
 * « _ », « __ » ou des tirets. Aucun segment vide, aucun « .. » ni « . » (grammaire de la spécification de
 * distribution OCI) : « a/../b » et « a//b » sont refusés.
 */
const SEGMENT_DEPOT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const IMAGE = new RegExp(
  `^([a-z0-9.-]+(?::[0-9]{2,5})?)/(${SEGMENT_DEPOT}(?:/${SEGMENT_DEPOT})*)@(sha256:[0-9a-f]{64})$`,
);

export function analyserSource(source: unknown, registreInterne: string): SourceAnalysee {
  if (typeof source !== 'object' || source === null) throw new ErreurMetier('SOURCE_INVALID', 422, 'source absente');
  const s = source as { image?: unknown; git?: unknown; archive?: { sha256?: unknown } };
  if (s.git !== undefined)
    throw new ErreurMetier(
      'SOURCE_GIT_NOT_VERIFIED',
      501,
      'APP-03 : la construction depuis un dépôt Git n’est pas livrée (non vérifié) ; le constructeur isolé est à décider par le MOA',
    );
  if (typeof s.image === 'string') {
    const m = IMAGE.exec(s.image);
    if (m === null) throw new ErreurMetier('SOURCE_INVALID', 422, 'APP-03 : image désignée par son empreinte exigée');
    if (m[1] !== registreInterne)
      throw new ErreurMetier('IMAGE_REGISTRY_EXTERNAL', 422, 'APP-03 et SEC-11 : image du registre interne seulement');
    return { type: 'image', reference: s.image, depot: m[2] ?? '', empreinte: m[3] ?? '' };
  }
  const h = s.archive?.sha256;
  if (typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)) return { type: 'archive', sha256: h };
  throw new ErreurMetier('SOURCE_INVALID', 422, 'APP-03 : source inconnue (image, git ou archive)');
}

/**
 * APP-03, SEC-11 — appartenance de l'image : convention du registre interne, le PREMIER segment du dépôt est
 * l'identifiant de l'organisation (« <organisation>/<nom> »). Une image du dépôt d'un autre locataire est refusée,
 * même signée par la clé du MOA (la signature atteste l'origine, pas le droit de l'employer).
 */
export function exigerImageDeLOrganisation(
  source: Extract<SourceAnalysee, { type: 'image' }>,
  identifiantOrganisation: string,
): void {
  const [premier, ...reste] = source.depot.split('/');
  if (premier !== identifiantOrganisation || reste.length === 0)
    throw new ErreurMetier(
      'IMAGE_NOT_OWNED',
      422,
      'APP-03 : le dépôt de l’image doit appartenir à l’organisation (« <organisation>/<nom> »)',
    );
}

/** Magasin des archives déposées (par empreinte) ; absent : aucune archive ne peut être vérifiée. */
export interface PorteArchives {
  lire(sha256: string): Promise<Buffer | undefined>;
}

/**
 * APP-03 : voie « archive ZIP » — l'archive est lue par son empreinte et VALIDÉE avant toute mise en file ; une
 * archive absente ou invalide est refusée (ARCHIVE_INVALID, 422). Rien n'est extrait ici.
 */
export async function controlerArchiveDeposee(
  source: Extract<SourceAnalysee, { type: 'archive' }>,
  archives: PorteArchives,
  limites: LimitesArchive = LIMITES_ARCHIVE_DEFAUT,
): Promise<{ fichiers: number; octets: number }> {
  const zip = await archives.lire(source.sha256);
  if (zip === undefined)
    throw new ErreurMetier('ARCHIVE_INVALID', 422, 'APP-03 : archive introuvable à cette empreinte');
  return validerArchiveZip(zip, source.sha256, limites);
}

/**
 * Clé d'unicité d'un nom d'entrée : NFKC, pliage de la casse (majuscules puis minuscules : « ß » et « SS » se
 * rejoignent), NFKC de nouveau, sans barre finale.
 */
export function cleUnicite(nom: string): string {
  return nom.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFKC').replace(/\/$/, '');
}

export interface LimitesArchive {
  readonly tailleMax: number;
  readonly fichiersMax: number;
  readonly fichierMax: number;
  readonly totalMax: number;
  /** Rapport maximal taille décompressée / taille compressée (bombe de décompression). */
  readonly rapportMax: number;
}
/**
 * Décision de l'utilisateur du 2026-12-29 (à signer par le MOA) : AUCUNE limite fonctionnelle de taille. Les valeurs
 * ci-dessous sont des plafonds de SÉCURITÉ très élevés, réglables (variables SOUVERAIN_DEPOT_*, voir limites-depot.ts) ;
 * le vrai garde-fou est le quota de disque de l'organisation et le rapport de compression (bombe).
 */
export const GIO = 1024 * 1024 * 1024;
export const LIMITES_ARCHIVE_DEFAUT: LimitesArchive = {
  tailleMax: 20 * GIO,
  fichiersMax: 1_000_000,
  fichierMax: 20 * GIO,
  totalMax: 200 * GIO,
  rapportMax: 100,
};

const refus = (m: string): ErreurMetier => new ErreurMetier('ARCHIVE_INVALID', 422, `APP-03 : ${m}`);

/** Nom d'entrée sûr : relatif, sans « .. », sans barre inverse, sans octet nul ni lettre de lecteur. */
export function nomEntreeSur(nom: string, longueurMax = 255): boolean {
  // La forme NFKC est jugée AUSSI : « ．． » (pleine chasse) ou « ／ » deviennent « .. » et « / » à la normalisation.
  const n = nom.normalize('NFKC');
  if (n !== nom && !nomEntreeSur(n, longueurMax)) return false;
  if (nom.length === 0 || nom.length > longueurMax || nom.includes('\0') || nom.includes('\\')) return false;
  if (nom.startsWith('/') || /^[A-Za-z]:/.test(nom)) return false;
  return !nom.split('/').some((seg, i, a) => seg === '..' || seg === '.' || (seg === '' && i !== a.length - 1));
}

/**
 * Valide une archive ZIP : empreinte SHA-256 déclarée, noms (traversée de chemins), liens symboliques, chiffrement,
 * ZIP64, doublons, limites de nombre et de taille, rapport de compression. Chaque entrée est RÉELLEMENT
 * décompressée (bornée) et son CRC-32 contrôlé : les tailles déclarées ne sont pas crues sur parole.
 */
export function validerArchiveZip(
  zip: Buffer,
  sha256Attendu: string,
  limites: LimitesArchive = LIMITES_ARCHIVE_DEFAUT,
): { fichiers: number; octets: number } {
  const { fichiers, octets } = lireArchiveZip(zip, sha256Attendu, limites);
  return { fichiers, octets };
}

/** Un fichier extrait d'une archive validée (les répertoires n'y figurent pas). */
export interface EntreeArchive {
  readonly chemin: string;
  readonly octets: Buffer;
}

/**
 * Même validation que `validerArchiveZip`, et rend les fichiers décompressés (APP-03 : le déploiement statique les
 * publie). Aucune entrée n'est rendue si une seule est refusée.
 */
export function lireArchiveZip(
  zip: Buffer,
  sha256Attendu: string,
  limites: LimitesArchive = LIMITES_ARCHIVE_DEFAUT,
): { fichiers: number; octets: number; entrees: EntreeArchive[] } {
  const entrees: EntreeArchive[] = [];
  if (zip.length > limites.tailleMax) throw refus('archive trop grande');
  if (createHash('sha256').update(zip).digest('hex') !== sha256Attendu) throw refus('empreinte SHA-256 différente');
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65535); i--)
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw refus('fin de répertoire central introuvable');
  const total = zip.readUInt16LE(eocd + 10);
  const tailleRep = zip.readUInt32LE(eocd + 12);
  const decalageRep = zip.readUInt32LE(eocd + 16);
  if (total === 0xffff || tailleRep === 0xffffffff || decalageRep === 0xffffffff) throw refus('ZIP64 non admis');
  if (total > limites.fichiersMax) throw refus('trop de fichiers');
  if (decalageRep + tailleRep > eocd) throw refus('répertoire central hors de l’archive');
  const vus = new Set<string>();
  const dossiers = new Set<string>();
  const parents = new Set<string>();
  let pos = decalageRep;
  let octets = 0;
  for (let n = 0; n < total; n++) {
    if (pos + 46 > zip.length || zip.readUInt32LE(pos) !== 0x02014b50) throw refus('répertoire central corrompu');
    const hote = zip.readUInt8(pos + 5);
    const fanions = zip.readUInt16LE(pos + 8);
    const methode = zip.readUInt16LE(pos + 10);
    const crc = zip.readUInt32LE(pos + 16);
    const comp = zip.readUInt32LE(pos + 20);
    const decomp = zip.readUInt32LE(pos + 24);
    const lNom = zip.readUInt16LE(pos + 28);
    const lExtra = zip.readUInt16LE(pos + 30);
    const lComm = zip.readUInt16LE(pos + 32);
    const attr = zip.readUInt32LE(pos + 38);
    const local = zip.readUInt32LE(pos + 42);
    const nom = zip.subarray(pos + 46, pos + 46 + lNom).toString('utf8');
    pos += 46 + lNom + lExtra + lComm;
    if (!nomEntreeSur(nom)) throw refus(`nom d’entrée refusé : ${nom.slice(0, 80)}`);
    // Doublon : après normalisation Unicode (NFC et NFKC) et pliage de la casse ; un fichier et un dossier de même
    // nom, ou un fichier sous un chemin qui est déjà un fichier, se heurtent aussi.
    const cle = cleUnicite(nom);
    if (vus.has(cle)) throw refus(`entrée en double : ${nom}`);
    vus.add(cle);
    const segments = cle.split('/');
    for (let i = 1; i < segments.length; i++)
      if (vus.has(segments.slice(0, i).join('/')) && !dossiers.has(segments.slice(0, i).join('/')))
        throw refus(`entrée sous un fichier de même nom : ${nom}`);
    if (!nom.endsWith('/') && parents.has(cle)) throw refus(`fichier du nom d’un dossier : ${nom}`);
    if (nom.endsWith('/')) dossiers.add(cle);
    for (let i = 1; i < segments.length; i++) parents.add(segments.slice(0, i).join('/'));
    if ((fanions & 1) !== 0) throw refus('entrée chiffrée');
    // Lien symbolique : mode Unix S_IFLNK dans les attributs externes, QUEL QUE SOIT l'hôte déclaré (3 Unix,
    // 19 OS X, ou tout autre : le champ est lisible partout). Hôte NTFS : point d'analyse (0x400).
    if (((attr >>> 16) & 0o170000) === 0o120000 || (hote === 10 && (attr & 0x400) !== 0))
      throw refus(`lien symbolique refusé : ${nom}`);
    if (methode !== 0 && methode !== 8) throw refus('méthode de compression non admise');
    if (decomp > limites.fichierMax) throw refus(`fichier trop grand : ${nom}`);
    octets += decomp;
    if (octets > limites.totalMax) throw refus('taille décompressée totale excessive');
    if (decomp > 0 && (comp === 0 || decomp / comp > limites.rapportMax))
      throw refus(`rapport de compression excessif : ${nom}`);
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw refus('en-tête local introuvable');
    const lNomLocal = zip.readUInt16LE(local + 26);
    const lExtraLocal = zip.readUInt16LE(local + 28);
    if (zip.subarray(local + 30, local + 30 + lNomLocal).toString('utf8') !== nom)
      throw refus('nom local différent du répertoire central');
    const debut = local + 30 + lNomLocal + lExtraLocal;
    if (debut + comp > decalageRep) throw refus('données hors de l’archive');
    if (nom.endsWith('/')) {
      if (decomp !== 0) throw refus('répertoire avec contenu');
      continue;
    }
    const brut = zip.subarray(debut, debut + comp);
    let contenu: Buffer;
    try {
      contenu = methode === 0 ? brut : inflateRawSync(brut, { maxOutputLength: decomp + 1 });
    } catch {
      throw refus(`données corrompues ou plus grandes que déclaré : ${nom}`);
    }
    if (contenu.length !== decomp) throw refus(`taille déclarée fausse : ${nom}`);
    if (crc32(contenu) !== crc) throw refus(`CRC-32 faux : ${nom}`);
    entrees.push({ chemin: nom, octets: contenu });
  }
  return { fichiers: total, octets, entrees };
}
