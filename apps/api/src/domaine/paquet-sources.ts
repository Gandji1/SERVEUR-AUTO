import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { crc32, createGunzip, createInflateRaw } from 'node:zlib';
import { ErreurMetier } from './erreurs.js';
import { cleUnicite, nomEntreeSur, type LimitesArchive } from './source-deploiement.js';

/**
 * APP-03 — PAQUET DE SOURCES : l'unique forme d'entrée d'un dépôt de code. Le client (portail, `souverain-agent publier`)
 * normalise un DOSSIER, un ZIP, un TAR / TAR.GZ ou des FICHIERS SIMPLES en UNE archive (zip, tar ou tar.gz) ; le serveur la
 * valide ICI, quel que soit le client, par les MÊMES contrôles : chemins absolus ou « .. », liens symboliques et fichiers
 * spéciaux, noms Unicode piégés (contrôles, inversion bidirectionnelle, normalisation NFKC), doublons (casse et Unicode
 * compris), bombes de décompression (rapport de compression ET plafonds), entrées ZIP qui se chevauchent, chiffrement,
 * CRC-32 faux, ZIP64 (archives de plus de 4 Gio) et données cachées après la fin d'un TAR.
 *
 * VALIDATION EN FLUX : l'archive n'est jamais chargée en mémoire. Un ZIP est lu par plages (répertoire central à la fin,
 * puis chaque entrée) ; un TAR / TAR.GZ est lu d'un seul trait. La mémoire utilisée ne dépend que du nombre d'entrées
 * (les noms), jamais de la taille du contenu. Chaque fichier est haché au passage (inventaire) et peut être confié à un
 * visiteur (antivirus en flux, publication).
 */
export type FormatPaquet = 'zip' | 'tar' | 'tar.gz';
export const FORMATS_PAQUET: readonly FormatPaquet[] = ['zip', 'tar', 'tar.gz'];

/** Archive à accès aléatoire (fichier, objet S3 par plages, mémoire). */
export interface SourceAlea {
  readonly taille: number;
  lire(debut: number, longueur: number): Promise<Buffer>;
  /** Octets [debut, fin[ en flux. */
  flux(debut: number, fin: number): AsyncIterable<Uint8Array>;
}

export interface VisiteurFichier {
  debut(chemin: string, taille: number): Promise<void> | void;
  donnees(morceau: Buffer): Promise<void> | void;
  fin(): Promise<void> | void;
}

export interface OptionsValidation {
  readonly limites: LimitesArchive;
  /** Fournit un visiteur pour un fichier (antivirus en flux, publication) ; absent : aucun. */
  readonly visiteur?: (chemin: string, taille: number) => VisiteurFichier | undefined;
}

export interface InventairePaquet {
  readonly format: FormatPaquet;
  readonly fichiers: number;
  readonly dossiers: number;
  /** Octets décompressés (contenu des fichiers). */
  readonly octets: number;
  /** Empreinte de la liste « sha256  chemin » triée (même définition que l'inventaire d'un site statique). */
  readonly sha256: string;
  /** Dossier unique qui contient tout (« mon-projet/ »), sinon vide : le dossier d'un `webkitdirectory`. */
  readonly racine: string;
  readonly dockerfile?: string;
  readonly indexHtml: boolean;
  /** Nombre de fichiers .sql de `db/` (migrations ordonnées par nom, ou export). */
  readonly fichiersBase: number;
  /** Les 50 premiers chemins (aperçu pour l'audit ; jamais de contenu). */
  readonly apercu: readonly string[];
}

const refus = (m: string, code = 'ARCHIVE_INVALID', statut = 422): ErreurMetier =>
  new ErreurMetier(code, statut, `APP-03 : ${m}`);
export const tropGrand = (m: string): ErreurMetier => refus(m, 'ARCHIVE_TOO_LARGE', 413);
const bombe = (m: string): ErreurMetier => refus(m, 'ARCHIVE_BOMB');

const LONGUEUR_NOM_MAX = 1024;
/** Contrôles C0 et DEL, zéro-largeur, marques et isolats bidirectionnels, BOM : noms piégés (affichage trompeur). */
function nomPiege(nom: string): boolean {
  for (const c of nom) {
    const p = c.codePointAt(0) ?? 0;
    if (p <= 0x1f || (p >= 0x7f && p <= 0x9f) || (p >= 0x200b && p <= 0x200f) || (p >= 0x202a && p <= 0x202e))
      return true;
    if ((p >= 0x2060 && p <= 0x2064) || (p >= 0x2066 && p <= 0x2069) || p === 0xfeff) return true;
  }
  return false;
}

/** Nom d'entrée normalisé : un « ./ » de tête (tar -C dossier .) est retiré ; rend `undefined` pour la racine « ./ ». */
export function nomDeLArchive(brut: string, dossier: boolean): string | undefined {
  let nom = brut;
  while (nom.startsWith('./')) nom = nom.slice(2);
  if (nom === '' || nom === '.') return undefined;
  if (dossier && !nom.endsWith('/')) nom += '/';
  if (nomPiege(nom))
    throw refus(`nom d’entrée piégé (caractère de contrôle ou d’inversion) : ${JSON.stringify(nom.slice(0, 80))}`);
  if (!nomEntreeSur(nom, LONGUEUR_NOM_MAX)) throw refus(`nom d’entrée refusé : ${nom.slice(0, 80)}`);
  return nom;
}

/** Registre des noms : doublons (NFC, NFKC, casse), fichier du nom d'un dossier, entrée sous un fichier. */
class RegistreNoms {
  private readonly vus = new Set<string>();
  private readonly dossiers = new Set<string>();
  private readonly parents = new Set<string>();
  ajouter(nom: string): void {
    const cle = cleUnicite(nom);
    if (this.vus.has(cle)) throw refus(`entrée en double : ${nom}`);
    this.vus.add(cle);
    const seg = cle.split('/');
    for (let i = 1; i < seg.length; i++) {
      const p = seg.slice(0, i).join('/');
      if (this.vus.has(p) && !this.dossiers.has(p)) throw refus(`entrée sous un fichier de même nom : ${nom}`);
    }
    if (!nom.endsWith('/') && this.parents.has(cle)) throw refus(`fichier du nom d’un dossier : ${nom}`);
    if (nom.endsWith('/')) this.dossiers.add(cle);
    for (let i = 1; i < seg.length; i++) this.parents.add(seg.slice(0, i).join('/'));
  }
}

/** Accumulateur de l'inventaire. */
class Inventaire {
  readonly noms = new RegistreNoms();
  private readonly lignes: string[] = [];
  private readonly chemins: string[] = [];
  fichiers = 0;
  dossiers = 0;
  octets = 0;
  constructor(private readonly l: LimitesArchive) {}
  dossier(nom: string): void {
    this.noms.ajouter(nom);
    this.dossiers++;
    if (this.fichiers + this.dossiers > this.l.fichiersMax) throw refus('trop d’entrées');
  }
  fichier(nom: string, taille: number): void {
    this.noms.ajouter(nom);
    if (taille > this.l.fichierMax) throw tropGrand(`fichier trop grand : ${nom}`);
    this.octets += taille;
    if (this.octets > this.l.totalMax) throw tropGrand('taille décompressée totale excessive');
    this.fichiers++;
    if (this.fichiers + this.dossiers > this.l.fichiersMax) throw refus('trop d’entrées');
  }
  hacher(nom: string, sha: string): void {
    this.lignes.push(`${sha}  ${nom}`);
    this.chemins.push(nom);
  }
  conclure(format: FormatPaquet): InventairePaquet {
    const tries = this.lignes
      .map((l, i) => ({ l, c: this.chemins[i] ?? '' }))
      .sort((a, b) => (a.c < b.c ? -1 : a.c > b.c ? 1 : 0));
    const sha256 = createHash('sha256')
      .update(tries.map((x) => x.l).join('\n'))
      .digest('hex');
    const tops = new Set(this.chemins.map((c) => c.split('/')[0] ?? ''));
    const unique = tops.size === 1 ? [...tops][0] : undefined;
    const sousDossier = unique !== undefined && this.chemins.every((c) => c.startsWith(`${unique}/`));
    const base = (racine: string): InventairePaquet => {
      const a = (n: string): boolean => this.chemins.includes(`${racine}${n}`);
      const dockerfile = ['Dockerfile', 'Containerfile'].find(a);
      return {
        format,
        fichiers: this.fichiers,
        dossiers: this.dossiers,
        octets: this.octets,
        sha256,
        racine,
        ...(dockerfile !== undefined ? { dockerfile } : {}),
        indexHtml: a('index.html'),
        fichiersBase: this.chemins.filter((c) => c.startsWith(`${racine}db/`) && c.endsWith('.sql')).length,
        apercu: tries.slice(0, 50).map((x) => x.c),
      };
    };
    const a = base('');
    if (a.dockerfile !== undefined || a.indexHtml || a.fichiersBase > 0 || !sousDossier) return a;
    return base(`${unique}/`);
  }
}

// ── SOURCES ─────────────────────────────────────────────────────────────────────────────────────────────

export function sourceTampon(b: Buffer): SourceAlea {
  return {
    taille: b.length,
    lire: (d, l) => Promise.resolve(b.subarray(d, d + l)),
    flux: (d, f) => Readable.from([b.subarray(d, f)]),
  };
}

export async function sourceFichier(chemin: string): Promise<{ source: SourceAlea; fermer(): Promise<void> }> {
  const h = await open(chemin, 'r');
  const { size } = await h.stat();
  return {
    source: {
      taille: size,
      async lire(debut, longueur) {
        const b = Buffer.alloc(longueur);
        const { bytesRead } = await h.read(b, 0, longueur, debut);
        return b.subarray(0, bytesRead);
      },
      flux: (d, f) => createReadStream(chemin, { start: d, end: f - 1, highWaterMark: 1 << 20 }),
    },
    fermer: () => h.close(),
  };
}

/** Détecte le format par les OCTETS (jamais par l'extension). */
export function detecterFormat(tete: Buffer): FormatPaquet | undefined {
  if (tete.length >= 4 && tete.readUInt32LE(0) === 0x04034b50) return 'zip';
  if (tete.length >= 4 && tete.readUInt32LE(0) === 0x06054b50) return 'zip';
  if (tete.length >= 2 && tete[0] === 0x1f && tete[1] === 0x8b) return 'tar.gz';
  if (tete.length >= 262 && tete.subarray(257, 262).toString('latin1') === 'ustar') return 'tar';
  return undefined;
}

// ── ZIP, par plages ─────────────────────────────────────────────────────────────────────────────────────

const CD_MEMOIRE_MAX = 512 * 1024 * 1024;
const num = (b: bigint, quoi: string): number => {
  if (b > BigInt(Number.MAX_SAFE_INTEGER)) throw refus(`${quoi} hors limites`);
  return Number(b);
};

async function* morceaux(flux: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
  for await (const m of flux) yield Buffer.from(m.buffer, m.byteOffset, m.byteLength);
}

async function validerContenuZip(
  src: SourceAlea,
  debut: number,
  comp: number,
  methode: number,
  decomp: number,
  crcAttendu: number,
  nom: string,
  l: LimitesArchive,
  vis: VisiteurFichier | undefined,
): Promise<string> {
  const sha = createHash('sha256');
  let crc = 0;
  let n = 0;
  const traiter = async (m: Buffer): Promise<void> => {
    n += m.length;
    if (n > decomp) throw refus(`données plus grandes que déclaré : ${nom}`);
    crc = crc32(m, crc);
    sha.update(m);
    if (vis !== undefined) await vis.donnees(m);
  };
  try {
    if (methode === 0) for await (const m of morceaux(src.flux(debut, debut + comp))) await traiter(m);
    else {
      const inf = createInflateRaw({ chunkSize: 256 * 1024 });
      const entree = Readable.from(src.flux(debut, debut + comp));
      entree.on('error', (e) => inf.destroy(e));
      entree.pipe(inf);
      for await (const m of inf as AsyncIterable<Buffer>) {
        await traiter(m);
        if (n > l.rapportMax * Math.max(comp, 1024)) throw bombe(`rapport de compression excessif : ${nom}`);
      }
    }
  } catch (e) {
    if (e instanceof ErreurMetier) throw e;
    throw refus(`données corrompues : ${nom}`);
  }
  if (n !== decomp) throw refus(`taille déclarée fausse : ${nom}`);
  if (crc !== crcAttendu) throw refus(`CRC-32 faux : ${nom}`);
  return sha.digest('hex');
}

export async function validerZip(src: SourceAlea, o: OptionsValidation): Promise<InventairePaquet> {
  const l = o.limites;
  if (src.taille > l.tailleMax) throw tropGrand('archive trop grande');
  const lecture = Math.min(src.taille, 22 + 65535 + 20);
  const debutQueue = src.taille - lecture;
  const queue = await src.lire(debutQueue, lecture);
  let eocd = -1;
  for (let i = queue.length - 22; i >= 0; i--)
    if (queue.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw refus('fin de répertoire central introuvable');
  if (eocd + 22 + queue.readUInt16LE(eocd + 20) !== queue.length) throw refus('données après la fin de l’archive');
  if (queue.readUInt16LE(eocd + 4) !== 0 || queue.readUInt16LE(eocd + 6) !== 0)
    throw refus('archive en plusieurs volumes');
  let total = queue.readUInt16LE(eocd + 10);
  let tailleRep = queue.readUInt32LE(eocd + 12);
  let decalageRep = queue.readUInt32LE(eocd + 16);
  let finRep = debutQueue + eocd;
  if (total === 0xffff || tailleRep === 0xffffffff || decalageRep === 0xffffffff) {
    // ZIP64 : localisateur (20 octets) juste avant la fin, puis enregistrement de fin ZIP64.
    if (eocd < 20 || queue.readUInt32LE(eocd - 20) !== 0x07064b50) throw refus('ZIP64 : localisateur introuvable');
    const pos64 = num(queue.readBigUInt64LE(eocd - 20 + 8), 'ZIP64');
    if (pos64 + 56 > src.taille) throw refus('ZIP64 : enregistrement hors de l’archive');
    const z = await src.lire(pos64, 56);
    if (z.length < 56 || z.readUInt32LE(0) !== 0x06064b50) throw refus('ZIP64 : enregistrement de fin corrompu');
    total = num(z.readBigUInt64LE(32), 'ZIP64');
    tailleRep = num(z.readBigUInt64LE(40), 'ZIP64');
    decalageRep = num(z.readBigUInt64LE(48), 'ZIP64');
    finRep = pos64;
  }
  if (total > l.fichiersMax) throw refus('trop d’entrées');
  if (decalageRep + tailleRep > finRep) throw refus('répertoire central hors de l’archive');
  if (tailleRep > CD_MEMOIRE_MAX) throw refus('répertoire central trop volumineux');
  const rep = await src.lire(decalageRep, tailleRep);
  if (rep.length !== tailleRep) throw refus('répertoire central tronqué');
  const inv = new Inventaire(l);
  const plages: [number, number][] = [];
  let pos = 0;
  for (let n = 0; n < total; n++) {
    if (pos + 46 > rep.length || rep.readUInt32LE(pos) !== 0x02014b50) throw refus('répertoire central corrompu');
    const hote = rep.readUInt8(pos + 5);
    const fanions = rep.readUInt16LE(pos + 8);
    const methode = rep.readUInt16LE(pos + 10);
    const crc = rep.readUInt32LE(pos + 16);
    let comp = rep.readUInt32LE(pos + 20);
    let decomp = rep.readUInt32LE(pos + 24);
    const lNom = rep.readUInt16LE(pos + 28);
    const lExtra = rep.readUInt16LE(pos + 30);
    const lComm = rep.readUInt16LE(pos + 32);
    const attr = rep.readUInt32LE(pos + 38);
    let local = rep.readUInt32LE(pos + 42);
    if (pos + 46 + lNom + lExtra + lComm > rep.length) throw refus('répertoire central corrompu');
    const brut = rep.subarray(pos + 46, pos + 46 + lNom).toString('utf8');
    const extra = rep.subarray(pos + 46 + lNom, pos + 46 + lNom + lExtra);
    pos += 46 + lNom + lExtra + lComm;
    if (decomp === 0xffffffff || comp === 0xffffffff || local === 0xffffffff) {
      // Champ « ZIP64 étendu » (0x0001) : les valeurs saturées y figurent dans cet ordre.
      let e = 0;
      let lu = false;
      while (e + 4 <= extra.length) {
        const id = extra.readUInt16LE(e);
        const t = extra.readUInt16LE(e + 2);
        if (id === 1) {
          let p = e + 4;
          const suivant = (): number => {
            if (p + 8 > e + 4 + t) throw refus('ZIP64 : champ étendu incomplet');
            const v = num(extra.readBigUInt64LE(p), 'ZIP64');
            p += 8;
            return v;
          };
          if (decomp === 0xffffffff) decomp = suivant();
          if (comp === 0xffffffff) comp = suivant();
          if (local === 0xffffffff) local = suivant();
          lu = true;
          break;
        }
        e += 4 + t;
      }
      if (!lu) throw refus('ZIP64 : champ étendu absent');
    }
    const dossier = brut.endsWith('/');
    const nom = nomDeLArchive(brut, dossier);
    if ((fanions & 0x41) !== 0) throw refus('entrée chiffrée');
    // Lien symbolique : mode Unix S_IFLNK, QUEL QUE SOIT l'hôte déclaré ; hôte NTFS : point d'analyse (0x400).
    if (((attr >>> 16) & 0o170000) === 0o120000 || (hote === 10 && (attr & 0x400) !== 0))
      throw refus(`lien symbolique refusé : ${brut.slice(0, 80)}`);
    if (((attr >>> 16) & 0o170000) !== 0 && ![0o100000, 0o040000].includes((attr >>> 16) & 0o170000))
      throw refus(`fichier spécial refusé : ${brut.slice(0, 80)}`);
    if (methode !== 0 && methode !== 8) throw refus('méthode de compression non admise');
    if (nom === undefined) continue;
    if (dossier) {
      if (decomp !== 0) throw refus('répertoire avec contenu');
      inv.dossier(nom);
      continue;
    }
    inv.fichier(nom, decomp);
    if (methode === 0 && comp !== decomp) throw refus(`taille stockée incohérente : ${nom}`);
    if (decomp > 0 && (comp === 0 || decomp / comp > l.rapportMax))
      throw bombe(`rapport de compression excessif : ${nom}`);
    if (local + 30 > src.taille) throw refus('en-tête local introuvable');
    const lh = await src.lire(local, 30);
    if (lh.length < 30 || lh.readUInt32LE(0) !== 0x04034b50) throw refus('en-tête local introuvable');
    const lNomLocal = lh.readUInt16LE(26);
    const lExtraLocal = lh.readUInt16LE(28);
    const nomLocal = (await src.lire(local + 30, lNomLocal)).toString('utf8');
    if (nomLocal !== brut) throw refus('nom local différent du répertoire central');
    const debut = local + 30 + lNomLocal + lExtraLocal;
    if (debut + comp > decalageRep) throw refus('données hors de l’archive');
    plages.push([local, debut + comp]);
    const vis = o.visiteur?.(nom, decomp);
    await vis?.debut(nom, decomp);
    const sha = await validerContenuZip(src, debut, comp, methode, decomp, crc, nom, l, vis);
    await vis?.fin();
    inv.hacher(nom, sha);
  }
  if (pos !== rep.length) throw refus('répertoire central : octets en trop');
  // Entrées qui se chevauchent : technique des bombes « recouvrantes » (une même donnée comptée plusieurs fois).
  plages.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < plages.length; i++)
    if ((plages[i]?.[0] ?? 0) < (plages[i - 1]?.[1] ?? 0)) throw bombe('entrées qui se chevauchent');
  return inv.conclure('zip');
}

// ── TAR et TAR.GZ, en flux ──────────────────────────────────────────────────────────────────────────────

class LecteurFlux {
  private tampons: Buffer[] = [];
  private enTampon = 0;
  private readonly it: AsyncIterator<Buffer>;
  fini = false;
  constructor(flux: AsyncIterable<Buffer>) {
    this.it = flux[Symbol.asyncIterator]();
  }
  private async remplir(n: number): Promise<void> {
    while (this.enTampon < n && !this.fini) {
      const r = await this.it.next();
      if (r.done === true) this.fini = true;
      else if (r.value.length > 0) {
        this.tampons.push(r.value);
        this.enTampon += r.value.length;
      }
    }
  }
  /** Exactement n octets ; `null` si le flux est fini sans octet ; erreur s'il est tronqué. */
  async exactement(n: number): Promise<Buffer | null> {
    await this.remplir(n);
    if (this.enTampon === 0) return null;
    if (this.enTampon < n) throw refus('archive tronquée');
    return this.prendre(n);
  }
  private prendre(n: number): Buffer {
    const tout = this.tampons.length === 1 ? (this.tampons[0] as Buffer) : Buffer.concat(this.tampons);
    const r = tout.subarray(0, n);
    const reste = tout.subarray(n);
    this.tampons = reste.length > 0 ? [reste] : [];
    this.enTampon = reste.length;
    return r;
  }
  /** Passe n octets au rappel, morceau par morceau (mémoire bornée). */
  async consommer(n: number, rappel: (m: Buffer) => Promise<void> | void): Promise<void> {
    let restant = n;
    while (restant > 0) {
      await this.remplir(1);
      if (this.enTampon === 0) throw refus('archive tronquée');
      const t = this.tampons.shift() as Buffer;
      this.enTampon -= t.length;
      const m = t.subarray(0, restant);
      if (t.length > restant) {
        this.tampons.unshift(t.subarray(restant));
        this.enTampon += t.length - restant;
      }
      restant -= m.length;
      await rappel(m);
    }
  }
  /** Vrai si tout le reste est nul (bourrage de fin de tar) ; lit jusqu'à la fin. */
  async resteNul(): Promise<boolean> {
    let nul = true;
    for (;;) {
      await this.remplir(1);
      if (this.enTampon === 0) return nul;
      const t = this.tampons.shift() as Buffer;
      this.enTampon -= t.length;
      if (nul && t.some((x) => x !== 0)) nul = false;
    }
  }
}

function octal(b: Buffer, nom: string): number {
  if (((b[0] ?? 0) & 0x80) !== 0) {
    // Base 256 (GNU) : fichiers de plus de 8 Gio.
    let v = BigInt((b[0] ?? 0) & 0x7f);
    for (let i = 1; i < b.length; i++) v = (v << 8n) | BigInt(b[i] ?? 0);
    return num(v, `tar : ${nom}`);
  }
  const t = b.toString('latin1').replace(/\0.*$/s, '').trim();
  if (t === '') return 0;
  if (!/^[0-7]+$/.test(t)) throw refus(`tar : champ « ${nom} » invalide`);
  return parseInt(t, 8);
}

function textePosix(b: Buffer): string {
  const i = b.indexOf(0);
  return (i < 0 ? b : b.subarray(0, i)).toString('utf8');
}

function enregistrementsPax(b: Buffer): Map<string, string> {
  const r = new Map<string, string>();
  let p = 0;
  while (p < b.length) {
    const sp = b.indexOf(0x20, p);
    const len = Number(b.subarray(p, sp).toString('latin1'));
    if (sp < 0 || !Number.isInteger(len) || len < 5 || p + len > b.length || b[p + len - 1] !== 0x0a)
      throw refus('tar : en-tête étendu corrompu');
    const kv = b.subarray(sp + 1, p + len - 1).toString('utf8');
    const eq = kv.indexOf('=');
    if (eq < 1) throw refus('tar : en-tête étendu corrompu');
    r.set(kv.slice(0, eq), kv.slice(eq + 1));
    p += len;
  }
  return r;
}

const PAX_MAX = 1024 * 1024;

export async function validerTar(
  flux: AsyncIterable<Uint8Array>,
  gz: boolean,
  o: OptionsValidation,
): Promise<InventairePaquet> {
  const l = o.limites;
  let compresse = 0;
  let decompresse = 0;
  const source = (async function* (): AsyncGenerator<Buffer> {
    for await (const m of flux) {
      compresse += m.length;
      yield Buffer.from(m.buffer, m.byteOffset, m.byteLength);
    }
  })();
  let lecture: AsyncIterable<Buffer> = source;
  if (gz) {
    const g = createGunzip({ chunkSize: 256 * 1024 });
    const entree = Readable.from(source);
    entree.on('error', (e) => g.destroy(e));
    entree.pipe(g);
    lecture = (async function* (): AsyncGenerator<Buffer> {
      try {
        for await (const m of g as AsyncIterable<Buffer>) {
          decompresse += m.length;
          // Bombe : rapport mesuré sur l'ensemble, après une franchise de 1 Mio décompressé.
          if (decompresse > 1024 * 1024 && decompresse > l.rapportMax * Math.max(compresse, 1))
            throw bombe('rapport de compression excessif');
          yield m;
        }
      } catch (e) {
        if (e instanceof ErreurMetier) throw e;
        throw refus('flux gzip corrompu');
      }
    })();
  }
  const lect = new LecteurFlux(lecture);
  const inv = new Inventaire(l);
  let pax: Map<string, string> | undefined;
  let longNom: string | undefined;
  let blocsNuls = 0;
  let entrees = 0;
  for (;;) {
    const h = await lect.exactement(512);
    if (h === null) break;
    if (h.every((x) => x === 0)) {
      blocsNuls++;
      if (blocsNuls >= 2) break;
      continue;
    }
    if (blocsNuls > 0) throw refus('tar : entrée après un bloc nul');
    entrees++;
    // Somme de contrôle : les 8 octets du champ comptent comme des espaces.
    let somme = 0;
    for (let i = 0; i < 512; i++) somme += i >= 148 && i < 156 ? 0x20 : (h[i] ?? 0);
    if (octal(h.subarray(148, 156), 'somme de contrôle') !== somme) throw refus('tar : somme de contrôle fausse');
    const type = String.fromCharCode(h[156] ?? 0x30);
    let taille = octal(h.subarray(124, 136), 'taille');
    const prefixe = h.subarray(257, 262).toString('latin1') === 'ustar' ? textePosix(h.subarray(345, 500)) : '';
    let nom = textePosix(h.subarray(0, 100));
    if (prefixe !== '') nom = `${prefixe}/${nom}`;
    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      if (taille > PAX_MAX) throw refus('tar : en-tête étendu trop grand');
      const corps = Buffer.concat(
        await (async (): Promise<Buffer[]> => {
          const parts: Buffer[] = [];
          await lect.consommer(taille, (m) => void parts.push(Buffer.from(m)));
          return parts;
        })(),
      );
      const bourrage = (512 - (taille % 512)) % 512;
      await lect.consommer(bourrage, () => undefined);
      if (type === 'x') pax = enregistrementsPax(corps);
      else if (type === 'L') longNom = textePosix(corps);
      else if (type === 'K') throw refus('tar : cible de lien longue refusée');
      else {
        const g = enregistrementsPax(corps);
        if (g.has('path') || g.has('size') || g.has('linkpath'))
          throw refus('tar : en-tête étendu global qui fixe un chemin ou une taille refusé');
      }
      continue;
    }
    if (pax?.has('path') === true) nom = pax.get('path') ?? nom;
    else if (longNom !== undefined) nom = longNom;
    if (pax?.has('size') === true) {
      const s = Number(pax.get('size'));
      if (!Number.isSafeInteger(s) || s < 0) throw refus('tar : taille étendue invalide');
      taille = s;
    }
    pax = undefined;
    longNom = undefined;
    if (type === '1' || type === '2') throw refus(`lien refusé : ${nom.slice(0, 80)}`);
    if (type !== '0' && type !== '\0' && type !== '5')
      throw refus(`tar : type d’entrée refusé (${JSON.stringify(type)}) : ${nom.slice(0, 80)}`);
    const dossier = type === '5';
    const n = nomDeLArchive(nom, dossier);
    if (dossier) {
      if (n !== undefined) inv.dossier(n);
      if (taille > 0) await lect.consommer(taille + ((512 - (taille % 512)) % 512), () => undefined);
      continue;
    }
    if (n === undefined) throw refus('tar : fichier sans nom');
    inv.fichier(n, taille);
    const sha = createHash('sha256');
    const vis = o.visiteur?.(n, taille);
    await vis?.debut(n, taille);
    await lect.consommer(taille, async (m) => {
      sha.update(m);
      if (vis !== undefined) await vis.donnees(m);
    });
    await vis?.fin();
    await lect.consommer((512 - (taille % 512)) % 512, () => undefined);
    inv.hacher(n, sha.digest('hex'));
  }
  if (entrees === 0 && blocsNuls === 0) throw refus('archive vide ou qui n’est pas un tar');
  if (!(await lect.resteNul())) throw refus('tar : données cachées après la fin de l’archive');
  return inv.conclure(gz ? 'tar.gz' : 'tar');
}

/** Valide un paquet de sources de tout format admis ; le format déclaré doit être celui des octets. */
export async function validerPaquet(
  src: SourceAlea,
  formatDeclare: FormatPaquet | undefined,
  o: OptionsValidation,
): Promise<InventairePaquet> {
  if (src.taille > o.limites.tailleMax) throw tropGrand('archive trop grande');
  const reel = detecterFormat(await src.lire(0, 512));
  if (reel === undefined) throw refus('format non reconnu (zip, tar ou tar.gz attendus)');
  if (formatDeclare !== undefined && formatDeclare !== reel)
    throw refus(`le format déclaré (${formatDeclare}) n’est pas celui des octets (${reel})`);
  if (reel === 'zip') return validerZip(src, o);
  return validerTar(src.flux(0, src.taille), reel === 'tar.gz', o);
}
