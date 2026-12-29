/**
 * Paquet de sources côté navigateur (APP-03) : un DOSSIER (webkitdirectory), une ARCHIVE (zip, tar, tar.gz) ou des FICHIERS SIMPLES
 * sont ramenés à UNE archive. Dossier et fichiers deviennent un tar (ustar, base 256 au-delà de 8 Gio) fait de Blob : le
 * navigateur référence les fichiers sans les charger, quelle que soit la taille. Le serveur refait toutes les vérifications.
 */
export type FormatDepot = 'zip' | 'tar' | 'tar.gz' | 'sql' | 'sql.gz' | 'dump';

export interface Entree {
  readonly chemin: string;
  readonly fichier: Blob;
}

export interface PaquetPret {
  readonly blob: Blob;
  readonly format: FormatDepot;
  readonly nombre: number;
}

export class ErreurPaquet extends Error {
  constructor(
    readonly code: 'VIDE' | 'NOM_TROP_LONG' | 'BASE_UN_FICHIER' | 'FORMAT_INCONNU' | 'DOUBLON',
    readonly detail = '',
  ) {
    super(code);
  }
}

export const formatDeNom = (nom: string): FormatDepot | undefined => {
  const n = nom.toLowerCase();
  if (n.endsWith('.tar.gz') || n.endsWith('.tgz')) return 'tar.gz';
  if (n.endsWith('.tar')) return 'tar';
  if (n.endsWith('.zip')) return 'zip';
  if (n.endsWith('.sql.gz')) return 'sql.gz';
  if (n.endsWith('.sql')) return 'sql';
  if (n.endsWith('.dump')) return 'dump';
  return undefined;
};

const ENC = new TextEncoder();
const octal = (v: number, n: number): string => v.toString(8).padStart(n - 1, '0') + '\0';

/** En-tête ustar de 512 octets d'un fichier régulier (mode 0644) ; refuse les noms de plus de 255 octets. */
export function enteteTar(chemin: string, taille: number, mtime: number): Uint8Array<ArrayBuffer> {
  const nom = ENC.encode(chemin);
  let prefixe = new Uint8Array(0);
  let court = nom;
  if (nom.length > 100) {
    let coupe = -1;
    for (let i = nom.length - 1; i > 0; i--)
      if (nom[i] === 0x2f && i <= 155 && nom.length - i - 1 <= 100 && nom.length - i - 1 > 0) {
        coupe = i;
        break;
      }
    if (coupe < 0) throw new ErreurPaquet('NOM_TROP_LONG', chemin);
    prefixe = nom.subarray(0, coupe);
    court = nom.subarray(coupe + 1);
  }
  const e = new Uint8Array(512);
  const ecrire = (o: number, v: Uint8Array | string): void => {
    e.set(typeof v === 'string' ? ENC.encode(v) : v, o);
  };
  ecrire(0, court);
  ecrire(100, '0000644\0');
  ecrire(108, '0000000\0');
  ecrire(116, '0000000\0');
  if (taille < 8 ** 11) ecrire(124, octal(taille, 12));
  else {
    // Base 256 (GNU) : fichiers de 8 Gio et plus.
    e[124] = 0x80;
    let r = BigInt(taille);
    for (let i = 135; i > 124; i--) {
      e[i] = Number(r & 0xffn);
      r >>= 8n;
    }
  }
  ecrire(136, octal(Math.max(0, Math.floor(mtime / 1000)), 12));
  e[156] = 0x30;
  ecrire(257, 'ustar\0');
  ecrire(263, '00');
  ecrire(345, prefixe);
  ecrire(148, '        ');
  let somme = 0;
  for (const o of e) somme += o;
  ecrire(148, `${somme.toString(8).padStart(6, '0')}\0 `);
  return e;
}

/** Chemin d'une entrée d'un dossier choisi : la racine choisie est retirée (le contenu va à la racine du paquet). */
/** Chemin relatif d'un fichier d'un dossier choisi ; vide hors dossier (et absent hors navigateur). */
const relatif = (f: File): string => (f as Partial<Pick<File, 'webkitRelativePath'>>).webkitRelativePath ?? '';

export function cheminDeDossier(f: File): string {
  const rel = relatif(f);
  if (rel === '') return f.name;
  const i = rel.indexOf('/');
  return i < 0 ? rel : rel.slice(i + 1);
}

/** Assemble un tar de Blob. Le bourrage (multiple de 512) et le bloc de fin sont de petits Blob ; rien n'est lu en mémoire. */
export function construireTar(entrees: readonly Entree[]): Blob {
  if (entrees.length === 0) throw new ErreurPaquet('VIDE');
  const vus = new Set<string>();
  const morceaux: BlobPart[] = [];
  for (const e of entrees) {
    const chemin = e.chemin.replaceAll('\\', '/').replace(/^\/+/, '');
    if (vus.has(chemin)) throw new ErreurPaquet('DOUBLON', chemin);
    vus.add(chemin);
    const m = e.fichier instanceof File ? e.fichier.lastModified : Date.now();
    morceaux.push(
      enteteTar(chemin, e.fichier.size, m),
      e.fichier,
      new Uint8Array((512 - (e.fichier.size % 512)) % 512),
    );
  }
  morceaux.push(new Uint8Array(1024));
  return new Blob(morceaux, { type: 'application/x-tar' });
}

/** Les quatre formes d'entrée : une archive seule (telle quelle), un dossier ou des fichiers (tar). `nature` « base » : un fichier. */
export function preparerPaquet(fichiers: readonly File[], nature: 'code' | 'base'): PaquetPret {
  if (fichiers.length === 0) throw new ErreurPaquet('VIDE');
  const dossier = fichiers.some((f) => relatif(f) !== '');
  if (!dossier && fichiers.length === 1) {
    const [f] = fichiers;
    if (f === undefined) throw new ErreurPaquet('VIDE');
    const format = formatDeNom(f.name);
    if (format !== undefined) {
      return { blob: f, format, nombre: 1 };
    }
    if (nature === 'base') throw new ErreurPaquet('FORMAT_INCONNU', f.name);
  }
  if (nature === 'base') throw new ErreurPaquet('BASE_UN_FICHIER');
  const entrees = fichiers.map((f) => ({ chemin: dossier ? cheminDeDossier(f) : f.name, fichier: f }));
  return { blob: construireTar(entrees), format: 'tar', nombre: entrees.length };
}
