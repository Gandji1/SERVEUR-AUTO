import { crc32 } from 'node:zlib';

/** Archive ZIP « stockée » (sans compression), pour fabriquer une base OSV d'essai : un fichier JSON par entrée. */
export function zipStocke(entrees: Readonly<Record<string, string>>): Buffer {
  const locaux: Buffer[] = [];
  const centraux: Buffer[] = [];
  let decalage = 0;
  for (const [nom, texte] of Object.entries(entrees)) {
    const donnees = Buffer.from(texte);
    const n = Buffer.from(nom);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0);
    l.writeUInt16LE(20, 4);
    l.writeUInt32LE(crc32(donnees), 14);
    l.writeUInt32LE(donnees.length, 18);
    l.writeUInt32LE(donnees.length, 22);
    l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt32LE(crc32(donnees), 16);
    c.writeUInt32LE(donnees.length, 20);
    c.writeUInt32LE(donnees.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(decalage, 42);
    const bloc = Buffer.concat([l, n, donnees]);
    locaux.push(bloc);
    centraux.push(Buffer.concat([c, n]));
    decalage += bloc.length;
  }
  const rep = Buffer.concat(centraux);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(centraux.length, 8);
  fin.writeUInt16LE(centraux.length, 10);
  fin.writeUInt32LE(rep.length, 12);
  fin.writeUInt32LE(decalage, 16);
  return Buffer.concat([...locaux, rep, fin]);
}
