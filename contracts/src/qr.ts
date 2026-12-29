/**
 * CLI-03 — code QR de l'amorçage de repli, produit côté serveur sans dépendance : mode octets, niveau de correction M,
 * versions 1 à 10 (jusqu'à 213 octets, largement assez pour une adresse d'amorçage). Norme ISO/IEC 18004.
 * Sortie : matrice de modules (vrai = sombre) puis SVG sans script. Relu par un décodeur indépendant dans l'essai
 * (OpenCV, hors dépôt) : voir tests/contracts/qr.test.ts pour ce que le dépôt prouve seul.
 */

/** [octets de correction par bloc, [[nombre de blocs, octets de données par bloc], …]] — niveau M. */
const BLOCS_M: readonly (readonly [number, readonly (readonly [number, number])[]])[] = [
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
const ALIGNEMENTS: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

export const QR_OCTETS_MAX = 213;

function capacite(version: number): number {
  const [, groupes] = BLOCS_M[version - 1] ?? [0, []];
  return groupes.reduce((s, [n, d]) => s + n * d, 0);
}

// Corps de Galois GF(256), polynôme 0x11D.
const EXP = new Array<number>(512).fill(0);
const LOG = new Array<number>(256).fill(0);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255] ?? 0;
}
const mul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : (EXP[(LOG[a] ?? 0) + (LOG[b] ?? 0)] ?? 0));

function correction(donnees: readonly number[], degre: number): number[] {
  let gen = [1];
  for (let i = 0; i < degre; i++) {
    const suivant = new Array<number>(gen.length + 1).fill(0);
    gen.forEach((c, j) => {
      suivant[j] = (suivant[j] ?? 0) ^ c;
      suivant[j + 1] = (suivant[j + 1] ?? 0) ^ mul(c, EXP[i] ?? 0);
    });
    gen = suivant;
  }
  const reste = [...donnees, ...new Array<number>(degre).fill(0)];
  for (let i = 0; i < donnees.length; i++) {
    const f = reste[i] ?? 0;
    if (f === 0) continue;
    gen.forEach((c, j) => {
      reste[i + j] = (reste[i + j] ?? 0) ^ mul(c, f);
    });
  }
  return reste.slice(donnees.length);
}

function mots(octets: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const pousser = (v: number, n: number): void => {
    for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1);
  };
  pousser(0b0100, 4);
  pousser(octets.length, version <= 9 ? 8 : 16);
  for (const o of octets) pousser(o, 8);
  const total = capacite(version) * 8;
  pousser(0, Math.min(4, total - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const sortie: number[] = [];
  for (let i = 0; i < bits.length; i += 8) sortie.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; sortie.length < capacite(version); pad ^= 0xec ^ 0x11) sortie.push(pad);
  return sortie;
}

function entrelacer(donnees: readonly number[], version: number): number[] {
  const [ec, groupes] = BLOCS_M[version - 1] ?? [0, []];
  const blocs: number[][] = [];
  let pos = 0;
  for (const [n, d] of groupes)
    for (let i = 0; i < n; i++) {
      blocs.push(donnees.slice(pos, pos + d));
      pos += d;
    }
  const corrections = blocs.map((b) => correction(b, ec));
  const sortie: number[] = [];
  const plus = Math.max(...blocs.map((b) => b.length));
  for (let i = 0; i < plus; i++) for (const b of blocs) if (i < b.length) sortie.push(b[i] ?? 0);
  for (let i = 0; i < ec; i++) for (const c of corrections) sortie.push(c[i] ?? 0);
  return sortie;
}

type Matrice = boolean[][];

function masque(m: number, x: number, y: number): boolean {
  switch (m) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function penalite(mat: Matrice): number {
  const n = mat.length;
  let p = 0;
  const lignes: boolean[][] = [];
  for (let i = 0; i < n; i++) {
    lignes.push(mat[i] ?? []);
    lignes.push((mat[i] ?? []).map((_, j) => mat[j]?.[i] ?? false));
  }
  for (const l of lignes) {
    let course = 1;
    for (let i = 1; i < n; i++) {
      if (l[i] === l[i - 1]) {
        course++;
        if (course === 5) p += 3;
        else if (course > 5) p += 1;
      } else course = 1;
    }
    // Motif 1:1:3:1:1 encadré de quatre modules clairs (règle 3).
    const s = l.map((b) => (b ? '1' : '0')).join('');
    for (const motif of ['00001011101', '10111010000']) {
      let k = s.indexOf(motif);
      while (k !== -1) {
        p += 40;
        k = s.indexOf(motif, k + 1);
      }
    }
  }
  for (let y = 0; y < n - 1; y++)
    for (let x = 0; x < n - 1; x++) {
      const c = mat[y]?.[x];
      if (c === mat[y]?.[x + 1] && c === mat[y + 1]?.[x] && c === mat[y + 1]?.[x + 1]) p += 3;
    }
  const sombres = mat.reduce((s, l) => s + l.filter(Boolean).length, 0);
  p += Math.floor(Math.abs((sombres * 100) / (n * n) - 50) / 5) * 10;
  return p;
}

/** Matrice du code QR (vrai = module sombre) pour un texte UTF-8, niveau M. Lève si le texte dépasse 213 octets. */
export function encoderQr(texte: string): boolean[][] {
  const octets = new TextEncoder().encode(texte);
  let version = 1;
  const besoin = (v: number): number => 1 + (v <= 9 ? 1 : 2) + octets.length; // mode + compteur + données, en octets (approx. haute)
  while (version <= 10 && capacite(version) < besoin(version)) version++;
  if (version > 10) throw new Error(`texte trop long pour le code QR (${String(octets.length)} octets, 213 au plus)`);
  const taille = 17 + 4 * version;
  const modules: Matrice = Array.from({ length: taille }, () => new Array<boolean>(taille).fill(false));
  const fonction: Matrice = Array.from({ length: taille }, () => new Array<boolean>(taille).fill(false));
  let cible: Matrice = modules;
  const poser = (x: number, y: number, v: boolean): void => {
    if (x < 0 || y < 0 || x >= taille || y >= taille) return;
    (cible[y] as boolean[])[x] = v;
    (fonction[y] as boolean[])[x] = true;
  };
  for (let i = 0; i < taille; i++) {
    poser(6, i, i % 2 === 0);
    poser(i, 6, i % 2 === 0);
  }
  const viseur = (cx: number, cy: number): void => {
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        poser(cx + dx, cy + dy, d !== 2 && d !== 4);
      }
  };
  viseur(3, 3);
  viseur(taille - 4, 3);
  viseur(3, taille - 4);
  const al = ALIGNEMENTS[version - 1] ?? [];
  for (const [i, cy] of al.entries())
    for (const [j, cx] of al.entries()) {
      if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) poser(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  const formats = (m: number): void => {
    const data = (0 << 3) | m; // niveau M = 00
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    const b = (i: number): boolean => ((bits >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) poser(8, i, b(i));
    poser(8, 7, b(6));
    poser(8, 8, b(7));
    poser(7, 8, b(8));
    for (let i = 9; i < 15; i++) poser(14 - i, 8, b(i));
    for (let i = 0; i < 8; i++) poser(taille - 1 - i, 8, b(i));
    for (let i = 8; i < 15; i++) poser(8, taille - 15 + i, b(i));
    poser(8, taille - 8, true);
  };
  formats(0);
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const v = ((bits >>> i) & 1) !== 0;
      const a = taille - 11 + (i % 3);
      const b = Math.floor(i / 3);
      poser(a, b, v);
      poser(b, a, v);
    }
  }
  const mots_ = entrelacer(mots(octets, version), version);
  let k = 0;
  for (let droite = taille - 1; droite >= 1; droite -= 2) {
    if (droite === 6) droite = 5;
    for (let v = 0; v < taille; v++)
      for (let j = 0; j < 2; j++) {
        const x = droite - j;
        const y = ((droite + 1) & 2) === 0 ? taille - 1 - v : v;
        if (!(fonction[y] as boolean[])[x] && k < mots_.length * 8) {
          (modules[y] as boolean[])[x] = (((mots_[k >>> 3] ?? 0) >>> (7 - (k & 7))) & 1) !== 0;
          k++;
        }
      }
  }
  let meilleur: Matrice | null = null;
  let meilleureNote = Infinity;
  for (let m = 0; m < 8; m++) {
    const essai = modules.map((l) => [...l]);
    for (let y = 0; y < taille; y++)
      for (let x = 0; x < taille; x++)
        if (!(fonction[y] as boolean[])[x] && masque(m, x, y)) (essai[y] as boolean[])[x] = !essai[y]?.[x];
    // Les bits de format dépendent du masque : écrits sur la copie.
    cible = essai;
    formats(m);
    cible = modules;
    const note = penalite(essai);
    if (note < meilleureNote) {
      meilleureNote = note;
      meilleur = essai;
    }
  }
  if (meilleur === null) throw new Error('aucun masque');
  return meilleur;
}

/** SVG du code QR : une seule forme, aucun script, bordure de 4 modules (zone de silence exigée par la norme). */
export function qrEnSvg(texte: string, moduleEnPixels = 6): string {
  const m = encoderQr(texte);
  const bord = 4;
  const n = m.length + 2 * bord;
  let d = '';
  m.forEach((ligne, y) => {
    ligne.forEach((s, x) => {
      if (s) d += `M${String(x + bord)} ${String(y + bord)}h1v1h-1z`;
    });
  });
  const px = String(n * moduleEnPixels);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(n)} ${String(n)}" width="${px}" height="${px}" ` +
    `shape-rendering="crispEdges" role="img" aria-label="Code QR"><rect width="100%" height="100%" fill="#fff"/>` +
    `<path d="${d}" fill="#000"/></svg>`
  );
}
