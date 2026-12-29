/**
 * Outils d'essai du paquet de sources (APP-03) : écrivains ZIP (avec ZIP64, liens, chevauchements, chiffrement) et TAR
 * (types, en-têtes étendus, base 256) écrits à la main, indépendants du code de production. Les entrées sont décrites
 * telles que l'attaquant les écrirait : le but est de fabriquer des archives MAUVAISES, pas seulement des bonnes.
 */
import { createHash } from 'node:crypto';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';

export interface EntreeZip {
  nom: string;
  donnees?: Buffer;
  methode?: 0 | 8;
  attr?: number;
  hote?: number;
  fanions?: number;
  nomLocal?: string;
  zip64?: boolean;
  crc?: number;
  tailleDeclaree?: number;
}

export interface OptionsZip {
  zip64?: boolean;
  suffixe?: Buffer;
}

export function enregistrementZip(e: EntreeZip, decalage: number): { local: Buffer; central: Buffer; crc: number } {
  const nom = Buffer.from(e.nom, 'utf8');
  const nomLocal = Buffer.from(e.nomLocal ?? e.nom, 'utf8');
  const brut = e.donnees ?? Buffer.alloc(0);
  const methode = e.methode ?? (e.nom.endsWith('/') || brut.length === 0 ? 0 : 8);
  const comp = methode === 8 ? deflateRawSync(brut) : brut;
  const crc = e.crc ?? crc32(brut);
  const l = Buffer.alloc(30);
  l.writeUInt32LE(0x04034b50, 0);
  l.writeUInt16LE(20, 4);
  l.writeUInt16LE(0x0800 | (e.fanions ?? 0), 6);
  l.writeUInt16LE(methode, 8);
  l.writeUInt32LE(crc, 14);
  l.writeUInt32LE(comp.length, 18);
  l.writeUInt32LE(brut.length, 22);
  l.writeUInt16LE(nomLocal.length, 26);
  const c = Buffer.alloc(46);
  const extra64 = Buffer.alloc(e.zip64 === true ? 28 : 0);
  if (e.zip64 === true) {
    extra64.writeUInt16LE(1, 0);
    extra64.writeUInt16LE(24, 2);
    extra64.writeBigUInt64LE(BigInt(e.tailleDeclaree ?? brut.length), 4);
    extra64.writeBigUInt64LE(BigInt(comp.length), 12);
    extra64.writeBigUInt64LE(BigInt(decalage), 20);
  }
  c.writeUInt32LE(0x02014b50, 0);
  c.writeUInt16LE(((e.hote ?? 3) << 8) | 30, 4);
  c.writeUInt16LE(20, 6);
  c.writeUInt16LE(0x0800 | (e.fanions ?? 0), 8);
  c.writeUInt16LE(methode, 10);
  c.writeUInt32LE(crc, 16);
  c.writeUInt32LE(e.zip64 === true ? 0xffffffff : comp.length, 20);
  c.writeUInt32LE(e.zip64 === true ? 0xffffffff : (e.tailleDeclaree ?? brut.length), 24);
  c.writeUInt16LE(nom.length, 28);
  c.writeUInt16LE(extra64.length, 30);
  c.writeUInt32LE(e.attr ?? ((e.nom.endsWith('/') ? 0o040755 : 0o100644) * 65536) >>> 0, 38);
  c.writeUInt32LE(e.zip64 === true ? 0xffffffff : decalage, 42);
  return {
    local: Buffer.concat([l, nomLocal, comp]),
    central: Buffer.concat([c, nom, extra64]),
    crc,
  };
}

export function zip(entrees: EntreeZip[], o: OptionsZip = {}): Buffer {
  const locaux: Buffer[] = [];
  const centraux: Buffer[] = [];
  let decalage = 0;
  for (const e of entrees) {
    const r = enregistrementZip(e, decalage);
    locaux.push(r.local);
    centraux.push(r.central);
    decalage += r.local.length;
  }
  const rep = Buffer.concat(centraux);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(o.zip64 === true ? 0xffff : entrees.length, 8);
  fin.writeUInt16LE(o.zip64 === true ? 0xffff : entrees.length, 10);
  fin.writeUInt32LE(o.zip64 === true ? 0xffffffff : rep.length, 12);
  fin.writeUInt32LE(o.zip64 === true ? 0xffffffff : decalage, 16);
  const milieu: Buffer[] = [];
  if (o.zip64 === true) {
    const z = Buffer.alloc(56);
    z.writeUInt32LE(0x06064b50, 0);
    z.writeBigUInt64LE(44n, 4);
    z.writeUInt16LE(45, 12);
    z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(BigInt(entrees.length), 24);
    z.writeBigUInt64LE(BigInt(entrees.length), 32);
    z.writeBigUInt64LE(BigInt(rep.length), 40);
    z.writeBigUInt64LE(BigInt(decalage), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(decalage + rep.length), 8);
    loc.writeUInt32LE(1, 16);
    milieu.push(z, loc);
  }
  return Buffer.concat([...locaux, rep, ...milieu, fin, ...(o.suffixe ? [o.suffixe] : [])]);
}

export interface EntreeTar {
  nom: string;
  donnees?: Buffer;
  /** '0' fichier, '5' dossier, '1' lien dur, '2' lien symbolique, '3' caractère, '4' bloc, '6' fifo, 'x' pax, 'L' GNU. */
  type?: string;
  lien?: string;
  sommeFausse?: boolean;
  tailleBase256?: bigint;
}

function enteteTar(e: EntreeTar, taille: number): Buffer {
  const h = Buffer.alloc(512);
  const nom = Buffer.from(e.nom, 'utf8');
  nom.copy(h, 0, 0, Math.min(100, nom.length));
  h.write('0000644\0', 100, 'latin1');
  h.write('0000000\0', 108, 'latin1');
  h.write('0000000\0', 116, 'latin1');
  if (e.tailleBase256 !== undefined) {
    h[124] = 0x80;
    h.writeBigUInt64BE(e.tailleBase256, 128);
  } else h.write(`${taille.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  h.write('00000000000\0', 136, 'latin1');
  h.write(e.type ?? (e.nom.endsWith('/') ? '5' : '0'), 156, 'latin1');
  if (e.lien !== undefined) h.write(e.lien, 157, 'utf8');
  h.write('ustar\u000000', 257, 'latin1');
  let somme = 0;
  for (let i = 0; i < 512; i++) somme += i >= 148 && i < 156 ? 0x20 : (h[i] ?? 0);
  h.write(`${(e.sommeFausse === true ? somme + 1 : somme).toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

export function enregistrementPax(cle: string, valeur: string): Buffer {
  const base = ` ${cle}=${valeur}\n`;
  let n = Buffer.byteLength(base) + 1;
  while (String(n).length + Buffer.byteLength(base) !== n) n = String(n).length + Buffer.byteLength(base);
  return Buffer.from(`${String(n)}${base}`);
}

export function tar(entrees: EntreeTar[], o: { suffixe?: Buffer; sansFin?: boolean; tronque?: number } = {}): Buffer {
  const parts: Buffer[] = [];
  for (const e of entrees) {
    const d = e.donnees ?? Buffer.alloc(0);
    parts.push(enteteTar(e, d.length));
    if (d.length > 0) parts.push(d, Buffer.alloc((512 - (d.length % 512)) % 512));
  }
  if (o.sansFin !== true) parts.push(Buffer.alloc(1024));
  if (o.suffixe !== undefined) parts.push(o.suffixe);
  const t = Buffer.concat(parts);
  return o.tronque !== undefined ? t.subarray(0, o.tronque) : t;
}

export const tgz = (t: Buffer): Buffer => gzipSync(t);
export const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
export const page = Buffer.from('<html>bonjour</html>'.repeat(20));
