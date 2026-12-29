/** Stockage de sources EN MÉMOIRE pour les essais (même contrat que StockageSourcesS3, sans réseau). */
import { createHash, randomBytes } from 'node:crypto';
import type { PartDeposee, StockageSources } from '../../apps/api/src/domaine/depots-sources.js';
import { sourceTampon, type SourceAlea } from '../../apps/api/src/domaine/paquet-sources.js';

export class StockageMemoire implements StockageSources {
  readonly objets = new Map<string, Buffer>();
  readonly envois = new Map<string, { cle: string; parts: Map<number, Buffer> }>();
  readonly journal: string[] = [];
  creer(cle: string): Promise<string> {
    const id = randomBytes(8).toString('hex');
    this.envois.set(id, { cle, parts: new Map() });
    this.journal.push(`creer ${cle}`);
    return Promise.resolve(id);
  }
  urlPart(cle: string, uploadId: string, numero: number, taille: number): string {
    return `mem://${cle}?uploadId=${uploadId}&partNumber=${String(numero)}&taille=${String(taille)}`;
  }
  /** Le « client » : dépose une part (comme le ferait le PUT présigné). */
  deposerPart(uploadId: string, numero: number, octets: Buffer): void {
    const e = this.envois.get(uploadId);
    if (e === undefined) throw new Error('envoi inconnu');
    e.parts.set(numero, octets);
  }
  parties(_cle: string, uploadId: string): Promise<readonly PartDeposee[]> {
    const e = this.envois.get(uploadId);
    if (e === undefined) return Promise.reject(new Error('NoSuchUpload'));
    return Promise.resolve(
      [...e.parts].map(([numero, b]) => ({
        numero,
        taille: b.length,
        etag: createHash('md5').update(b).digest('hex'),
      })),
    );
  }
  completer(cle: string, uploadId: string, parties: readonly PartDeposee[]): Promise<void> {
    const e = this.envois.get(uploadId);
    if (e === undefined) return Promise.reject(new Error('NoSuchUpload'));
    this.objets.set(cle, Buffer.concat(parties.map((p) => e.parts.get(p.numero) as Buffer)));
    this.envois.delete(uploadId);
    this.journal.push(`completer ${cle} ${String(parties.length)}`);
    return Promise.resolve();
  }
  abandonner(_cle: string, uploadId: string): Promise<void> {
    this.envois.delete(uploadId);
    this.journal.push('abandonner');
    return Promise.resolve();
  }
  taille(cle: string): Promise<number | null> {
    return Promise.resolve(this.objets.get(cle)?.length ?? null);
  }
  source(cle: string): Promise<SourceAlea> {
    const b = this.objets.get(cle);
    if (b === undefined) return Promise.reject(new Error('objet absent'));
    return Promise.resolve(sourceTampon(b));
  }
  supprimer(cle: string): Promise<void> {
    this.objets.delete(cle);
    return Promise.resolve();
  }
  urlLecture(cle: string): string {
    return `mem://${cle}`;
  }
  /** Dépose tout l'objet en parts du plan (comme un client complet). */
  deposerTout(uploadId: string, octets: Buffer, partie: number): void {
    for (let n = 1, d = 0; d < octets.length; n++, d += partie)
      this.deposerPart(uploadId, n, octets.subarray(d, d + partie));
  }
}
