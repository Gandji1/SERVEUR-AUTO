import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { ErreurMetier } from './erreurs.js';

/**
 * APP-05, SEC-11, E-28 §3 : vérification de la signature d'une image au format cosign (« simple signing »),
 * SANS appel à un service public ni au journal de transparence Sigstore (E-19) : seules les clés publiques du
 * MOA, fournies en configuration, font foi. Aucune dépendance ni binaire ajouté : node:crypto.
 *
 * Format lu (celui de cosign avec une clé) : le manifeste OCI de l'étiquette `sha256-<hex>.sig` du même dépôt
 * porte une couche de type `application/vnd.dev.cosign.simplesigning.v1+json` dont le contenu est la charge
 * signée, et l'annotation `dev.cosignproject.cosign/signature` la signature ECDSA P-256 (DER, base64) de cette
 * charge. La charge nomme l'empreinte du manifeste de l'image : une signature d'une autre image ne vaut rien.
 */
export const TYPE_CHARGE_COSIGN = 'application/vnd.dev.cosign.simplesigning.v1+json';
export const ANNOTATION_SIGNATURE = 'dev.cosignproject.cosign/signature';

export interface RegistreOci {
  /** Manifeste par étiquette ou empreinte ; undefined si absent. */
  manifeste(depot: string, reference: string): Promise<Buffer | undefined>;
  blob(depot: string, empreinte: string): Promise<Buffer | undefined>;
}

export interface CleSignature {
  readonly pem: string;
}

export interface SignatureVerifiee {
  /** SHA-256 (hexadécimal) de la clé publique SPKI DER qui a vérifié la signature. */
  readonly cle: string;
}

const EMPREINTE = /^sha256:[0-9a-f]{64}$/;
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export function empreinteCle(k: KeyObject): string {
  return sha256(k.export({ type: 'spki', format: 'der' }));
}

/**
 * Charge signée telle que cosign l'écrit pour (dépôt, empreinte). `reference` est le dépôt tel que le signataire
 * l'a nommé, avec ou sans hôte du registre (cosign écrit « hôte:port/dépôt »).
 */
export function chargeCosign(reference: string, empreinte: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      critical: {
        identity: { 'docker-reference': reference },
        image: { 'docker-manifest-digest': empreinte },
        type: 'cosign container image signature',
      },
      optional: null,
    }),
  );
}

/**
 * Dépôt désigné par une « docker-reference » : le premier composant est un hôte s'il contient « . » ou « : », ou
 * s'il vaut « localhost » (règle des références Docker) ; le reste est le dépôt.
 */
export function depotDeReference(reference: string): string {
  const i = reference.indexOf('/');
  if (i < 0) return reference;
  const tete = reference.slice(0, i);
  return tete.includes('.') || tete.includes(':') || tete === 'localhost' ? reference.slice(i + 1) : reference;
}

const refus = (message: string): ErreurMetier => new ErreurMetier('IMAGE_SIGNATURE_INVALID', 422, message);

/**
 * Vérifie que `empreinte` du dépôt `depot` est signée par l'une des clés du MOA. Échec fermé : aucune clé
 * configurée, signature absente, mal formée, d'une autre image ou d'une autre clé = refus.
 */
export async function verifierSignatureImage(
  registre: RegistreOci,
  depot: string,
  empreinte: string,
  cles: readonly CleSignature[],
): Promise<SignatureVerifiee> {
  if (!EMPREINTE.test(empreinte)) throw refus('empreinte d’image illisible');
  if (cles.length === 0) throw refus('aucune clé de signature du MOA configurée : image refusée');
  const publiques = cles.map((k) => createPublicKey(k.pem));
  for (const k of publiques)
    if (k.asymmetricKeyType !== 'ec' || k.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
      throw refus('clé de signature non ECDSA P-256');
  const manifeste = await registre.manifeste(depot, empreinte);
  if (manifeste === undefined) throw refus('image absente du registre interne');
  const sig = await registre.manifeste(depot, `sha256-${empreinte.slice(7)}.sig`);
  if (sig === undefined) throw refus('image non signée (aucune signature au registre)');
  let doc: { layers?: { mediaType?: string; digest?: string; annotations?: Record<string, string> }[] };
  try {
    doc = JSON.parse(sig.toString('utf8')) as typeof doc;
  } catch {
    throw refus('manifeste de signature illisible');
  }
  for (const couche of doc.layers ?? []) {
    if (couche.mediaType !== TYPE_CHARGE_COSIGN || couche.digest === undefined || !EMPREINTE.test(couche.digest))
      continue;
    const valeur = couche.annotations?.[ANNOTATION_SIGNATURE];
    if (valeur === undefined) continue;
    const charge = await registre.blob(depot, couche.digest);
    if (charge === undefined || `sha256:${sha256(charge)}` !== couche.digest) continue;
    let designe: string | undefined;
    let reference: unknown;
    try {
      const c = (
        JSON.parse(charge.toString('utf8')) as {
          critical?: { image?: { 'docker-manifest-digest'?: string }; identity?: { 'docker-reference'?: unknown } };
        }
      ).critical;
      designe = c?.image?.['docker-manifest-digest'];
      reference = c?.identity?.['docker-reference'];
    } catch {
      continue;
    }
    // La charge doit désigner CETTE image : sinon la signature d'une image servirait pour une autre.
    if (designe !== empreinte) continue;
    // …et CE dépôt : une signature recopiée sous un autre dépôt (même empreinte) ne vaut pas pour lui (APP-05).
    if (typeof reference !== 'string' || depotDeReference(reference) !== depot) continue;
    const brute = Buffer.from(valeur, 'base64');
    for (const k of publiques) if (verify('sha256', charge, k, brute)) return { cle: empreinteCle(k) };
  }
  throw refus('signature absente, altérée, d’une autre image ou d’un autre dépôt, ou d’une clé inconnue du MOA');
}
