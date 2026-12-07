/**
 * URL présignées SigV4 (DAT-10). Une URL présignée donne à un client — navigateur, application — le droit
 * d'accomplir UNE opération sur UN objet, pendant un temps court, sans lui confier la clé du compartiment.
 *
 * La signature est calculée avec `node:crypto` seul : aucune dépendance (ENG-01). La durée de validité est
 * PLAFONNÉE ICI : aucun appelant ne peut obtenir une URL valable plus longtemps que `EXPIRATION_PRESIGNEE_MAX_S`,
 * quoi qu'il demande. Le refus est explicite (RangeError) plutôt qu'un plafonnement silencieux : un appelant
 * qui croit détenir une URL d'une heure et en reçoit une de quinze minutes se découvrirait en panne trop tard.
 *
 * L'expiration est vérifiée par Garage, pas ici : elle est éprouvée sur Garage réel (tests/grappe/objets.test.ts).
 * Le corps n'est pas signé (UNSIGNED-PAYLOAD) : c'est la condition d'une URL utilisable par un client qui ne
 * connaît pas le contenu à l'avance. Le type et la taille sont donc contrôlés AVANT de délivrer l'URL (DAT-11),
 * et les limites de taille et de quota sont aussi posées sur le compartiment (DAT-12).
 */
import { createHash, createHmac } from 'node:crypto';

/** Durée de validité par défaut d'une URL présignée, en secondes. */
export const EXPIRATION_PRESIGNEE_DEFAUT_S = 300;
/** Plafond absolu, en secondes (15 minutes). Un envoi long se fractionne : chaque partie a sa propre URL. */
export const EXPIRATION_PRESIGNEE_MAX_S = 900;

export interface CleS3 {
  readonly id: string;
  readonly secret: string;
}

export type MethodePresignee = 'GET' | 'PUT' | 'HEAD' | 'DELETE' | 'POST';

export interface DemandePresignee {
  readonly methode: MethodePresignee;
  /** URL de base de l'API S3, sans chemin (« http://10.0.0.1:3900 »). Adressage par chemin. */
  readonly base: string;
  readonly compartiment: string;
  /** Clé de l'objet ; vide = opération sur le compartiment (règle de cycle de vie, par exemple). */
  readonly cle: string;
  readonly region: string;
  readonly acces: CleS3;
  /** Secondes de validité, entre 1 et `EXPIRATION_PRESIGNEE_MAX_S`. */
  readonly expireS?: number;
  /** Paramètres S3 signés avec l'URL (« partNumber », « uploadId », « uploads » pour un envoi fractionné). */
  readonly parametres?: Readonly<Record<string, string>>;
  readonly maintenant?: Date;
}

const sha256Hex = (x: string): string => createHash('sha256').update(x).digest('hex');
const hmac = (cle: Buffer | string, x: string): Buffer => createHmac('sha256', cle).update(x).digest();

/** Encodage RFC 3986 exigé par SigV4 (encodeURIComponent laisse passer ! ' ( ) *). */
const encoder = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Horodatage SigV4 « 20261207T101500Z ». */
const horodatage = (d: Date): string => d.toISOString().replace(/[-:]|\.\d{3}/g, '');

export function urlPresignee(d: DemandePresignee): string {
  const expireS = d.expireS ?? EXPIRATION_PRESIGNEE_DEFAUT_S;
  if (!Number.isInteger(expireS) || expireS < 1 || expireS > EXPIRATION_PRESIGNEE_MAX_S)
    throw new RangeError(`durée d'une URL présignée : entier entre 1 et ${String(EXPIRATION_PRESIGNEE_MAX_S)} s`);
  if (d.compartiment === '') throw new RangeError('compartiment requis');
  const base = new URL(d.base);
  const maintenant = horodatage(d.maintenant ?? new Date());
  const jour = maintenant.slice(0, 8);
  const portee = `${jour}/${d.region}/s3/aws4_request`;

  const chemin = `/${encoder(d.compartiment)}${d.cle === '' ? '' : `/${d.cle.split('/').map(encoder).join('/')}`}`;
  const requete: Record<string, string> = {
    ...d.parametres,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${d.acces.id}/${portee}`,
    'X-Amz-Date': maintenant,
    'X-Amz-Expires': String(expireS),
    'X-Amz-SignedHeaders': 'host',
  };
  const canoniqueRequete = Object.keys(requete)
    .sort()
    .map((k) => `${encoder(k)}=${encoder(requete[k] ?? '')}`)
    .join('&');
  const canonique = [d.methode, chemin, canoniqueRequete, `host:${base.host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join(
    '\n',
  );
  const aSigner = ['AWS4-HMAC-SHA256', maintenant, portee, sha256Hex(canonique)].join('\n');
  const cleSignature = hmac(hmac(hmac(hmac(`AWS4${d.acces.secret}`, jour), d.region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', cleSignature).update(aSigner).digest('hex');
  return `${base.origin}${chemin}?${canoniqueRequete}&X-Amz-Signature=${signature}`;
}
