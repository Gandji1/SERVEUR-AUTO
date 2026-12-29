/**
 * CLI-03 — le code QR d'amorçage de repli. Le dépôt prouve seul : structure (viseurs, synchronisation, module sombre),
 * information de format valide (code BCH) et RELECTURE complète de la charge (démasquage, parcours en zigzag,
 * désentrelacement, syndromes de Reed-Solomon nuls). Le décodage par un lecteur indépendant (OpenCV) se joue hors dépôt.
 */
import { describe, expect, it } from 'vitest';
import { encoderQr, qrEnSvg } from '../../contracts/src/qr.js';

const BLOCS_M: [number, [number, number][]][] = [
  [10, [[1, 16]]],
  [16, [[1, 28]]],
  [26, [[1, 44]]],
  [18, [[2, 32]]],
  [24, [[2, 43]]],
  [16, [[4, 27]]],
  [18, [[4, 31]]],
  [
    22,
    [
      [2, 38],
      [2, 39],
    ],
  ],
  [
    22,
    [
      [3, 36],
      [2, 37],
    ],
  ],
  [
    26,
    [
      [4, 43],
      [1, 44],
    ],
  ],
];
const ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

const exp: number[] = new Array<number>(512).fill(0);
const log: number[] = new Array<number>(256).fill(0);
for (let i = 0, x = 1; i < 255; i++) {
  exp[i] = x;
  log[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) exp[i] = exp[i - 255] ?? 0;
const gm = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : (exp[(log[a] ?? 0) + (log[b] ?? 0)] ?? 0));

/** Relit la charge d'une matrice : rend le texte, ou lève si une règle de la norme est violée. */
function relire(m: boolean[][]): string {
  const n = m.length;
  const v = (n - 17) / 4;
  const b = (x: number, y: number): number => (m[y]?.[x] ? 1 : 0);
  // Information de format : deux copies identiques, code BCH valide.
  let f1 = 0;
  for (let i = 0; i <= 5; i++) f1 |= b(8, i) << i;
  f1 |= (b(8, 7) << 6) | (b(8, 8) << 7) | (b(7, 8) << 8);
  for (let i = 9; i < 15; i++) f1 |= b(14 - i, 8) << i;
  let f2 = 0;
  for (let i = 0; i < 8; i++) f2 |= b(n - 1 - i, 8) << i;
  for (let i = 8; i < 15; i++) f2 |= b(8, n - 15 + i) << i;
  expect(f1).toBe(f2);
  const data = (f1 ^ 0x5412) >> 10;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  expect(((data << 10) | rem) ^ 0x5412).toBe(f1);
  expect(data >> 3).toBe(0); // niveau M
  const masque = data & 7;
  // Modules de fonction.
  const fct = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const marque = (x0: number, y0: number, w: number, h: number): void => {
    for (let y = y0; y < y0 + h; y++)
      for (let x = x0; x < x0 + w; x++) if (fct[y]?.[x] !== undefined) (fct[y] as boolean[])[x] = true;
  };
  marque(0, 0, 9, 9);
  marque(n - 8, 0, 8, 9);
  marque(0, n - 8, 9, 8);
  marque(6, 0, 1, n);
  marque(0, 6, n, 1);
  const al = ALIGN[v - 1] ?? [];
  al.forEach((cy, i) => {
    al.forEach((cx, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) return;
      marque(cx - 2, cy - 2, 5, 5);
    });
  });
  if (v >= 7) {
    marque(n - 11, 0, 3, 6);
    marque(0, n - 11, 6, 3);
  }
  // Parcours en zigzag.
  const bits: number[] = [];
  for (let d = n - 1; d >= 1; d -= 2) {
    if (d === 6) d = 5;
    for (let t = 0; t < n; t++)
      for (let j = 0; j < 2; j++) {
        const x = d - j;
        const y = ((d + 1) & 2) === 0 ? n - 1 - t : t;
        if (fct[y]?.[x]) continue;
        const inv = [
          (x + y) % 2 === 0,
          y % 2 === 0,
          x % 3 === 0,
          (x + y) % 3 === 0,
          (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
          ((x * y) % 2) + ((x * y) % 3) === 0,
          (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
          (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
        ][masque];
        bits.push(b(x, y) ^ (inv ? 1 : 0));
      }
  }
  const mots: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) mots.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  // Désentrelacement.
  const [ec, groupes] = BLOCS_M[v - 1] as (typeof BLOCS_M)[number];
  const tailles = groupes.flatMap(([c, d]) => new Array<number>(c).fill(d));
  const blocs = tailles.map(() => [] as number[]);
  const plus = Math.max(...tailles);
  let k = 0;
  for (let i = 0; i < plus; i++) tailles.forEach((t, j) => i < t && (blocs[j] as number[]).push(mots[k++] ?? 0));
  const eccs = tailles.map(() => [] as number[]);
  for (let i = 0; i < ec; i++) tailles.forEach((_, j) => (eccs[j] as number[]).push(mots[k++] ?? 0));
  // Syndromes de Reed-Solomon : le mot de code complet s'annule en α^0 … α^(ec-1).
  tailles.forEach((_, j) => {
    const mot = [...(blocs[j] as number[]), ...(eccs[j] as number[])];
    for (let s = 0; s < ec; s++) {
      let acc = 0;
      for (const c of mot) acc = gm(acc, exp[s] ?? 0) ^ c;
      expect(acc, `syndrome ${String(s)} du bloc ${String(j)}`).toBe(0);
    }
  });
  const donnees = blocs.flat();
  const flux = donnees.map((o) => o.toString(2).padStart(8, '0')).join('');
  expect(flux.slice(0, 4)).toBe('0100');
  const cc = v <= 9 ? 8 : 16;
  const len = parseInt(flux.slice(4, 4 + cc), 2);
  const oct = new Uint8Array(len);
  for (let i = 0; i < len; i++) oct[i] = parseInt(flux.slice(4 + cc + 8 * i, 12 + cc + 8 * i), 2);
  return new TextDecoder().decode(oct);
}

describe('CLI-03 — code QR de l’amorçage de repli', () => {
  const textes = [
    'https://acces.exemple.fr/ouvrir/boutique.bni',
    `https://acces.exemple.fr/ouvrir/${'x'.repeat(60)}.bni`,
    'é'.repeat(30),
    'y'.repeat(120),
    'w'.repeat(180),
    'z'.repeat(213),
    'A',
  ];
  it.each(textes)('CLI-03 : charge relue à l’identique, format et syndromes valides (%s)', (t) => {
    expect(relire(encoderQr(t))).toBe(t);
  });
  it('CLI-03 : viseurs aux trois coins, synchronisation, module sombre', () => {
    const m = encoderQr('https://acces.exemple.fr/');
    const n = m.length;
    for (const [x, y] of [
      [0, 0],
      [n - 7, 0],
      [0, n - 7],
    ] as const) {
      expect(m[y]?.[x]).toBe(true);
      expect(m[y + 3]?.[x + 3]).toBe(true);
      expect(m[y + 1]?.[x + 1]).toBe(false);
    }
    for (let i = 8; i < n - 8; i++) expect(m[6]?.[i]).toBe(i % 2 === 0);
    expect(m[n - 8]?.[8]).toBe(true);
  });
  it('CLI-03 : au-delà de 213 octets, refus net (jamais un code illisible)', () => {
    expect(() => encoderQr('z'.repeat(214))).toThrow(/trop long/);
  });
  it('CLI-03 : SVG sans script ni référence externe', () => {
    const s = qrEnSvg('https://acces.exemple.fr/');
    expect(s.startsWith('<svg')).toBe(true);
    expect(s).not.toMatch(/<script|href=|onload|javascript:/i);
  });
});
