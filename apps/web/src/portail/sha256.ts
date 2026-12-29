/**
 * SHA-256 incrémental (FIPS 180-4) : `crypto.subtle.digest` exige tout le contenu en mémoire, impossible pour un paquet de
 * plusieurs Gio ; ici le fichier est lu par morceaux et jamais gardé (APP-03).
 */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

const lu = (a: ArrayLike<number>, i: number): number => a[i] ?? 0;

export class Sha256 {
  private readonly h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly tampon = new Uint8Array(64);
  private rempli = 0;
  private total = 0;
  private readonly w = new Uint32Array(64);

  update(donnees: Uint8Array): this {
    this.total += donnees.length;
    let i = 0;
    if (this.rempli > 0) {
      const n = Math.min(64 - this.rempli, donnees.length);
      this.tampon.set(donnees.subarray(0, n), this.rempli);
      this.rempli += n;
      i = n;
      if (this.rempli === 64) {
        this.bloc(this.tampon, 0);
        this.rempli = 0;
      }
    }
    for (; i + 64 <= donnees.length; i += 64) this.bloc(donnees, i);
    if (i < donnees.length) {
      this.tampon.set(donnees.subarray(i), 0);
      this.rempli = donnees.length - i;
    }
    return this;
  }

  /** Empreinte hexadécimale ; l'objet ne sert plus ensuite. */
  hex(): string {
    const bits = this.total * 8;
    const bourrage = new Uint8Array((this.rempli < 56 ? 56 : 120) - this.rempli + 8);
    bourrage[0] = 0x80;
    const v = new DataView(bourrage.buffer);
    v.setUint32(bourrage.length - 8, Math.floor(bits / 2 ** 32));
    v.setUint32(bourrage.length - 4, bits >>> 0);
    this.update(bourrage);
    return Array.from(this.h, (x) => x.toString(16).padStart(8, '0')).join('');
  }

  private bloc(d: Uint8Array, o: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++)
      w[i] =
        ((lu(d, o + 4 * i) << 24) |
          (lu(d, o + 4 * i + 1) << 16) |
          (lu(d, o + 4 * i + 2) << 8) |
          lu(d, o + 4 * i + 3)) >>>
        0;
    for (let i = 16; i < 64; i++) {
      const a = lu(w, i - 15);
      const b = lu(w, i - 2);
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (lu(w, i - 16) + s0 + lu(w, i - 7) + s1) >>> 0;
    }
    let [a, b, c, d2, e, f, g, h] = this.h as unknown as number[] as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + lu(K, i) + lu(w, i)) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d2 + t1) >>> 0;
      d2 = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    const s = this.h;
    s[0] = (lu(s, 0) + a) >>> 0;
    s[1] = (lu(s, 1) + b) >>> 0;
    s[2] = (lu(s, 2) + c) >>> 0;
    s[3] = (lu(s, 3) + d2) >>> 0;
    s[4] = (lu(s, 4) + e) >>> 0;
    s[5] = (lu(s, 5) + f) >>> 0;
    s[6] = (lu(s, 6) + g) >>> 0;
    s[7] = (lu(s, 7) + h) >>> 0;
  }
}

/** SHA-256 d'un Blob lu par tranches de 8 Mio (mémoire constante) ; `progres` reçoit les octets lus. */
export async function sha256Blob(blob: Blob, progres?: (lus: number) => void): Promise<string> {
  const s = new Sha256();
  const lecteur = blob.stream().getReader();
  let lus = 0;
  for (;;) {
    const { done, value } = await lecteur.read();
    if (done) break;
    s.update(value);
    lus += value.length;
    progres?.(lus);
  }
  return s.hex();
}
