/**
 * Fichiers de plusieurs Gio GÉNÉRÉS À LA VOLÉE (jamais écrits sur le disque par le test, jamais en mémoire entière) :
 * un ZIP64 dont une entrée porte `taille` octets pseudo-aléatoires reproductibles (deux passes donnent les mêmes octets :
 * la première calcule la somme que le client annonce, la seconde envoie les parts). Taille RÉELLE, pas simulée.
 */
import { crc32 } from 'node:zlib';
import { enregistrementZip } from './outils-paquet.js';

const BLOC = 1024 * 1024;

/** Bloc de 1 Mio dépendant du numéro de bloc (xorshift32) : peu compressible, rapide à produire. */
export function blocAleatoire(numero: number): Buffer {
  const b = Buffer.alloc(BLOC);
  let x = (numero * 2654435761 + 88172645) >>> 0 || 1;
  for (let i = 0; i < BLOC; i += 4) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    b.writeUInt32LE(x, i);
  }
  return b;
}

export const NOM_GROS = 'projet/donnees/gros.bin';

/** Flux du zip (ZIP64) : Dockerfile, db/0001_init.sql, puis l'entrée de `taille` octets, puis le répertoire central. */
export async function* fluxZipGros(taille: number): AsyncGenerator<Buffer> {
  const petits = [
    enregistrementZip({ nom: 'projet/Dockerfile', donnees: Buffer.from('FROM scratch\nCOPY donnees /donnees\n') }, 0),
  ];
  const octetsPetit0 = petits[0]?.local.length ?? 0;
  petits.push(
    enregistrementZip(
      { nom: 'projet/db/0001_init.sql', donnees: Buffer.from('CREATE TABLE t (a int);\n') },
      octetsPetit0,
    ),
  );
  const debutGros = petits.reduce((n, p) => n + p.local.length, 0);
  for (const p of petits) yield p.local;
  const nom = Buffer.from(NOM_GROS);
  const extra = Buffer.alloc(20);
  extra.writeUInt16LE(1, 0);
  extra.writeUInt16LE(16, 2);
  extra.writeBigUInt64LE(BigInt(taille), 4);
  extra.writeBigUInt64LE(BigInt(taille), 12);
  const l = Buffer.alloc(30);
  l.writeUInt32LE(0x04034b50, 0);
  l.writeUInt16LE(45, 4);
  l.writeUInt16LE(0x0800, 6);
  l.writeUInt32LE(0xffffffff, 18);
  l.writeUInt32LE(0xffffffff, 22);
  l.writeUInt16LE(nom.length, 26);
  l.writeUInt16LE(extra.length, 28);
  yield Buffer.concat([l, nom, extra]);
  const debutDonnees = debutGros + 30 + nom.length + extra.length;
  let crc = 0;
  for (let reste = taille, n = 0; reste > 0; n++) {
    const b = blocAleatoire(n);
    const m = reste >= BLOC ? b : b.subarray(0, reste);
    crc = crc32(m, crc);
    reste -= m.length;
    yield m;
  }
  // Répertoire central : les deux petites entrées, puis la grosse (champ ZIP64 : tailles et décalage).
  const centraux: Buffer[] = petits.map((p) => p.central);
  const c = Buffer.alloc(46);
  const e64 = Buffer.alloc(28);
  e64.writeUInt16LE(1, 0);
  e64.writeUInt16LE(24, 2);
  e64.writeBigUInt64LE(BigInt(taille), 4);
  e64.writeBigUInt64LE(BigInt(taille), 12);
  e64.writeBigUInt64LE(BigInt(debutGros), 20);
  c.writeUInt32LE(0x02014b50, 0);
  c.writeUInt16LE((3 << 8) | 45, 4);
  c.writeUInt16LE(45, 6);
  c.writeUInt16LE(0x0800, 8);
  c.writeUInt32LE(crc, 16);
  c.writeUInt32LE(0xffffffff, 20);
  c.writeUInt32LE(0xffffffff, 24);
  c.writeUInt16LE(nom.length, 28);
  c.writeUInt16LE(e64.length, 30);
  c.writeUInt32LE((0o100644 * 65536) >>> 0, 38);
  c.writeUInt32LE(0xffffffff, 42);
  centraux.push(Buffer.concat([c, nom, e64]));
  const rep = Buffer.concat(centraux);
  const debutRep = debutDonnees + taille;
  const z = Buffer.alloc(56);
  z.writeUInt32LE(0x06064b50, 0);
  z.writeBigUInt64LE(44n, 4);
  z.writeUInt16LE(45, 12);
  z.writeUInt16LE(45, 14);
  z.writeBigUInt64LE(3n, 24);
  z.writeBigUInt64LE(3n, 32);
  z.writeBigUInt64LE(BigInt(rep.length), 40);
  z.writeBigUInt64LE(BigInt(debutRep), 48);
  const loc = Buffer.alloc(20);
  loc.writeUInt32LE(0x07064b50, 0);
  loc.writeBigUInt64LE(BigInt(debutRep + rep.length), 8);
  loc.writeUInt32LE(1, 16);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(0xffff, 8);
  fin.writeUInt16LE(0xffff, 10);
  fin.writeUInt32LE(0xffffffff, 12);
  fin.writeUInt32LE(0xffffffff, 16);
  yield Buffer.concat([rep, z, loc, fin]);
}

/** Regroupe un flux en PARTS de `taille` octets (la dernière peut être plus courte) : une part en mémoire à la fois. */
export async function* enParts(flux: AsyncIterable<Buffer>, taille: number): AsyncGenerator<Buffer> {
  let tampon: Buffer[] = [];
  let n = 0;
  for await (const m of flux) {
    let reste = m;
    while (reste.length > 0) {
      const place = taille - n;
      const bout = reste.subarray(0, place);
      tampon.push(bout);
      n += bout.length;
      reste = reste.subarray(bout.length);
      if (n === taille) {
        yield Buffer.concat(tampon);
        tampon = [];
        n = 0;
      }
    }
  }
  if (n > 0) yield Buffer.concat(tampon);
}
