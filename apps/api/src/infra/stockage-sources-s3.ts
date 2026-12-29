import type { PartDeposee, StockageSources } from '../domaine/depots-sources.js';
import type { SourceAlea } from '../domaine/paquet-sources.js';
import { urlPresignee, type CleS3, type MethodePresignee } from '../domaine/urls-presignees.js';

/**
 * Stockage de la quarantaine des SOURCES par l'API S3 de Garage : envoi MULTIPARTIE (CreateMultipartUpload, UploadPart,
 * ListParts, CompleteMultipartUpload, AbortMultipartUpload) et lecture PAR PLAGES (HEAD, GET avec « Range »). Chaque appel
 * du plan de contrôle passe par une URL présignée de courte durée (même chemin que celui d'un client, DAT-10). Les corps
 * ne sont jamais mis en mémoire : la lecture rend le flux de la réponse.
 *
 * `baseInterne` : l'adresse S3 telle que le plan de contrôle la joint ; `basePublique` : celle des CLIENTS (URL de parts).
 */
export interface AccesSourcesS3 {
  readonly baseInterne: string;
  readonly basePublique: string;
  readonly region: string;
  readonly compartiment: string;
  readonly acces: CleS3;
  /** Plage lue par requête de flux (défaut 64 Mio) : une requête par plage, reprise sans rien rejouer d'avant. */
  readonly plageOctets?: number;
}

const xml = (t: string, balise: string): string[] =>
  [...t.matchAll(new RegExp(`<${balise}>([\\s\\S]*?)</${balise}>`, 'g'))].map((m) => m[1] ?? '');

export class StockageSourcesS3 implements StockageSources {
  constructor(private readonly a: AccesSourcesS3) {}

  private url(
    base: string,
    methode: MethodePresignee,
    cle: string,
    o: {
      parametres?: Record<string, string>;
      entetes?: Record<string, string>;
      expireS?: number;
      maintenant?: Date;
    } = {},
  ): string {
    return urlPresignee({
      methode,
      base,
      compartiment: this.a.compartiment,
      cle,
      region: this.a.region,
      acces: this.a.acces,
      expireS: o.expireS ?? 120,
      ...(o.parametres ? { parametres: o.parametres } : {}),
      ...(o.entetes ? { entetes: o.entetes } : {}),
      ...(o.maintenant ? { maintenant: o.maintenant } : {}),
    });
  }

  private async appel(
    methode: MethodePresignee,
    cle: string,
    parametres?: Record<string, string>,
    corps?: string,
    entetes?: Record<string, string>,
  ): Promise<Response> {
    return fetch(this.url(this.a.baseInterne, methode, cle, parametres ? { parametres } : {}), {
      method: methode,
      ...(corps !== undefined ? { body: corps, headers: { 'content-type': 'application/xml' } } : {}),
      ...(entetes ? { headers: entetes } : {}),
      signal: AbortSignal.timeout(120_000),
    });
  }

  async creer(cle: string): Promise<string> {
    const r = await this.appel('POST', cle, { uploads: '' });
    const t = await r.text();
    const id = xml(t, 'UploadId')[0];
    if (!r.ok || id === undefined)
      throw new Error(`S3 CreateMultipartUpload ${cle} : ${String(r.status)} ${t.slice(0, 200)}`);
    return id;
  }

  urlPart(cle: string, uploadId: string, numero: number, taille: number, expireS: number, maintenant: Date): string {
    return this.url(this.a.basePublique, 'PUT', cle, {
      parametres: { partNumber: String(numero), uploadId },
      // La taille de la part est SIGNÉE : S3 refuse un corps d'une autre longueur.
      entetes: { 'content-length': String(taille) },
      expireS,
      maintenant,
    });
  }

  async parties(cle: string, uploadId: string): Promise<readonly PartDeposee[]> {
    const out: PartDeposee[] = [];
    let marqueur = '0';
    for (let i = 0; i < 20; i++) {
      const r = await this.appel('GET', cle, { uploadId, 'max-parts': '1000', 'part-number-marker': marqueur });
      const t = await r.text();
      if (!r.ok) throw new Error(`S3 ListParts ${cle} : ${String(r.status)} ${t.slice(0, 200)}`);
      for (const p of xml(t, 'Part'))
        out.push({
          numero: Number(xml(p, 'PartNumber')[0]),
          taille: Number(xml(p, 'Size')[0]),
          etag: (xml(p, 'ETag')[0] ?? '').replaceAll('&quot;', '"'),
        });
      if (xml(t, 'IsTruncated')[0] !== 'true') return out;
      marqueur = xml(t, 'NextPartNumberMarker')[0] ?? String(out[out.length - 1]?.numero ?? 0);
    }
    throw new Error('S3 ListParts : trop de pages');
  }

  async completer(cle: string, uploadId: string, parties: readonly PartDeposee[]): Promise<void> {
    const corps = `<CompleteMultipartUpload>${parties
      .map(
        (p) =>
          `<Part><PartNumber>${String(p.numero)}</PartNumber><ETag>${p.etag.replaceAll('"', '&quot;')}</ETag></Part>`,
      )
      .join('')}</CompleteMultipartUpload>`;
    const r = await this.appel('POST', cle, { uploadId }, corps);
    const t = await r.text();
    // S3 peut répondre 200 avec une erreur dans le corps.
    if (!r.ok || t.includes('<Error>'))
      throw new Error(`S3 CompleteMultipartUpload ${cle} : ${String(r.status)} ${t.slice(0, 200)}`);
  }

  async abandonner(cle: string, uploadId: string): Promise<void> {
    const r = await this.appel('DELETE', cle, { uploadId });
    if (!r.ok && r.status !== 404) throw new Error(`S3 AbortMultipartUpload ${cle} : ${String(r.status)}`);
  }

  async taille(cle: string): Promise<number | null> {
    const r = await this.appel('HEAD', cle);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`S3 HEAD ${cle} : ${String(r.status)}`);
    return Number(r.headers.get('content-length') ?? '0');
  }

  async source(cle: string): Promise<SourceAlea> {
    const taille = await this.taille(cle);
    if (taille === null) throw new Error(`S3 : objet absent ${cle}`);
    const plage = this.a.plageOctets ?? 64 * 1024 * 1024;
    const lireFlux = async function* (self: StockageSourcesS3, debut: number, fin: number): AsyncGenerator<Uint8Array> {
      for (let d = debut; d < fin; d += plage) {
        const f = Math.min(fin, d + plage) - 1;
        const r = await self.appel('GET', cle, undefined, undefined, { range: `bytes=${String(d)}-${String(f)}` });
        if (r.status !== 206 && !(r.status === 200 && d === 0 && f + 1 >= taille))
          throw new Error(`S3 GET ${cle} ${String(d)}-${String(f)} : ${String(r.status)}`);
        if (r.body === null) throw new Error('S3 GET sans corps');
        let n = 0;
        for await (const m of r.body as unknown as AsyncIterable<Uint8Array>) {
          n += m.length;
          yield m;
        }
        if (n !== f + 1 - d) throw new Error(`S3 GET ${cle} : plage tronquée (${String(n)} octets)`);
      }
    };
    return {
      taille,
      lire: async (debut, longueur) => {
        if (longueur <= 0 || debut >= taille) return Buffer.alloc(0);
        const fin = Math.min(taille, debut + longueur);
        const parts: Buffer[] = [];
        for await (const m of lireFlux(this, debut, fin)) parts.push(Buffer.from(m));
        return Buffer.concat(parts);
      },
      flux: (d, f) => lireFlux(this, d, f),
    };
  }

  async supprimer(cle: string): Promise<void> {
    const r = await this.appel('DELETE', cle);
    if (!r.ok && r.status !== 404) throw new Error(`S3 DELETE ${cle} : ${String(r.status)}`);
  }

  urlLecture(cle: string, expireS: number, maintenant: Date): string {
    return this.url(this.a.basePublique, 'GET', cle, { expireS, maintenant });
  }
}
