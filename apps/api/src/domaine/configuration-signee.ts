import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { ErreurMetier } from './erreurs.js';

/**
 * DNS-01, CLI-12 : configuration signée. Signature Ed25519 détachée (base64) sur les OCTETS exacts du fichier,
 * vérifiée contre une liste de clés publiques de confiance (plusieurs clés : rotation sans interruption).
 * L'empreinte est toujours RECALCULÉE ici sur le contenu reçu, jamais reprise de l'appelant.
 */
export function clesDeConfiance(pems: readonly string[]): KeyObject[] {
  if (pems.length === 0) throw new Error('configuration signée : aucune clé de confiance');
  return pems.map((pem) => {
    const k = createPublicKey(pem);
    if (k.asymmetricKeyType !== 'ed25519') throw new Error('configuration signée : clé Ed25519 attendue');
    return k;
  });
}

/** Rend l'empreinte SHA-256 du contenu si une clé de confiance l'a signé ; refuse sinon. */
export function verifierConfigurationSignee(contenu: Buffer, signature: string, cles: readonly KeyObject[]): string {
  const sig = /^[A-Za-z0-9+/]{86}==$/.test(signature) ? Buffer.from(signature, 'base64') : undefined;
  if (sig?.length !== 64 || !cles.some((k) => verify(null, contenu, k, sig)))
    throw new ErreurMetier('CONFIG_SIGNATURE_INVALID', 422, 'configuration non signée par une clé de confiance');
  return createHash('sha256').update(contenu).digest('hex');
}
