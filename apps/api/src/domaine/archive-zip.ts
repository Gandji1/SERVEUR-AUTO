import { crc32 } from 'node:zlib';
import { nomEntreeSur } from './source-deploiement.js';

/**
 * Écriture d'une archive ZIP DÉTERMINISTE (APP-03, APP-10) : entrées triées, méthode « stockée » (aucune dépendance
 * à la version de zlib), horodatage fixe (1980-01-01). Deux constructions du même contenu donnent la même empreinte :
 * c'est ce qui permet de figer l'empreinte d'un modèle de site dans son manifeste, et de comparer une sauvegarde
 * restaurée à l'original. L'archive produite passe `validerArchiveZip` (même lecteur que le déploiement).
 */
export interface FichierArchive {
  readonly chemin: string;
  readonly octets: Uint8Array;
}

const DATE_DOS = 0x0021; // 1980-01-01
const FANION_UTF8 = 0x0800;
const VERSION = 20;
/** Hôte « Unix » (3) et version 3.0 : permet d'y porter les droits (fichier ordinaire, 0644). */
const FAIT_PAR = (3 << 8) | 30;
const ATTRIBUTS = (0o100644 << 16) >>> 0;

export function construireArchive(fichiers: readonly FichierArchive[]): Buffer {
  const tries = [...fichiers].sort((a, b) => (a.chemin < b.chemin ? -1 : a.chemin > b.chemin ? 1 : 0));
  const locaux: Buffer[] = [];
  const centraux: Buffer[] = [];
  let decalage = 0;
  const vus = new Set<string>();
  for (const f of tries) {
    if (!nomEntreeSur(f.chemin) || f.chemin.endsWith('/')) throw new RangeError(`chemin refusé : ${f.chemin}`);
    if (vus.has(f.chemin)) throw new RangeError(`chemin en double : ${f.chemin}`);
    vus.add(f.chemin);
    const nom = Buffer.from(f.chemin, 'utf8');
    const corps = Buffer.from(f.octets);
    const crc = crc32(corps);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION, 4);
    local.writeUInt16LE(FANION_UTF8, 6);
    local.writeUInt16LE(0, 8); // stockée
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(DATE_DOS, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(corps.length, 18);
    local.writeUInt32LE(corps.length, 22);
    local.writeUInt16LE(nom.length, 26);
    local.writeUInt16LE(0, 28);
    locaux.push(local, nom, corps);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(FAIT_PAR, 4);
    central.writeUInt16LE(VERSION, 6);
    central.writeUInt16LE(FANION_UTF8, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(DATE_DOS, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(corps.length, 20);
    central.writeUInt32LE(corps.length, 24);
    central.writeUInt16LE(nom.length, 28);
    central.writeUInt32LE(ATTRIBUTS, 38);
    central.writeUInt32LE(decalage, 42);
    centraux.push(central, nom);
    decalage += local.length + nom.length + corps.length;
  }
  const rep = Buffer.concat(centraux);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(tries.length, 8);
  fin.writeUInt16LE(tries.length, 10);
  fin.writeUInt32LE(rep.length, 12);
  fin.writeUInt32LE(decalage, 16);
  return Buffer.concat([...locaux, rep, fin]);
}
