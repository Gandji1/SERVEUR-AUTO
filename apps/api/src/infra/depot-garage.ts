import type { DepotObjets } from '../domaine/depot-medias.js';
import { urlPresignee, type CleS3, type MethodePresignee } from '../domaine/urls-presignees.js';

/**
 * Dépôt d'objets sur Garage par l'API S3. Chaque requête passe par une URL présignée de courte durée (DAT-10) :
 * le même chemin que celui d'un client, donc éprouvé tel qu'il sert.
 */
export interface AccesGarage {
  readonly base: string;
  readonly region: string;
  readonly compartiment: string;
  readonly acces: CleS3;
}

export class DepotGarage implements DepotObjets {
  constructor(private readonly g: AccesGarage) {}

  /** Appel S3 par URL présignée. */
  appeler(
    methode: MethodePresignee,
    cle: string,
    o: { corps?: Uint8Array; type?: string; parametres?: Record<string, string>; compartiment?: string } = {},
    expireS = 60,
  ): Promise<Response> {
    const url = urlPresignee({
      methode,
      base: this.g.base,
      compartiment: o.compartiment ?? this.g.compartiment,
      cle,
      region: this.g.region,
      acces: this.g.acces,
      expireS,
      // Type et taille sont SIGNÉS : Garage refuse une requête dont l'en-tête diffère (DAT-11, DAT-12).
      ...(o.type && o.corps ? { entetes: { 'content-type': o.type, 'content-length': String(o.corps.length) } } : {}),
      ...(o.parametres ? { parametres: o.parametres } : {}),
    });
    return fetch(url, {
      method: methode,
      ...(o.type ? { headers: { 'content-type': o.type } } : {}),
      ...(o.corps ? { body: o.corps.slice().buffer } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  }

  async deposer(cle: string, octets: Uint8Array, type: string): Promise<void> {
    const r = await this.appeler('PUT', cle, { corps: octets, type });
    if (!r.ok) throw new Error(`Garage PUT ${cle} : ${String(r.status)} ${(await r.text()).slice(0, 200)}`);
  }

  async lire(cle: string): Promise<Uint8Array | null> {
    const r = await this.appeler('GET', cle);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Garage GET ${cle} : ${String(r.status)}`);
    return new Uint8Array(await r.arrayBuffer());
  }

  /** Taille de l'objet (HEAD) ; `null` s'il n'existe pas. */
  async taille(cle: string): Promise<number | null> {
    const r = await this.appeler('HEAD', cle);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Garage HEAD ${cle} : ${String(r.status)}`);
    return Number(r.headers.get('content-length') ?? '0');
  }

  async supprimer(cle: string): Promise<void> {
    const r = await this.appeler('DELETE', cle);
    if (!r.ok && r.status !== 404) throw new Error(`Garage DELETE ${cle} : ${String(r.status)}`);
  }

  /** DAT-12 : pose la règle de cycle de vie du compartiment (Garage : granularité au jour). */
  async poserCycleDeVie(xml: string): Promise<void> {
    const r = await this.appeler('PUT', '', { corps: new TextEncoder().encode(xml), parametres: { lifecycle: '' } });
    if (!r.ok) throw new Error(`Garage PutBucketLifecycle : ${String(r.status)} ${(await r.text()).slice(0, 200)}`);
  }

  /** Relit la règle posée ; `null` si le compartiment n'en a pas. */
  async lireCycleDeVie(): Promise<string | null> {
    const r = await this.appeler('GET', '', { parametres: { lifecycle: '' } });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Garage GetBucketLifecycle : ${String(r.status)}`);
    return r.text();
  }
}
