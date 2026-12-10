/**
 * Chiffrement applicatif des objets sensibles (DAT-14) : en plus du disque chiffré, l'application chiffre
 * AVANT d'écrire dans Garage. Un administrateur de Garage ou quiconque lit le disque d'un nœud ne voit que
 * des octets chiffrés.
 *
 * AES-256-GCM (node:crypto). Format : « SNC1 » | nonce (12) | texte chiffré | étiquette (16). L'identité de
 * l'objet (compartiment/clé) est liée au chiffrement (données authentifiées additionnelles) : un objet
 * recopié sous un autre nom est refusé au déchiffrement, il ne se laisse pas substituer.
 *
 * La clé de données NE VIENT PAS d'ici : elle est fournie par l'appelant, tirée du coffre (SOPS + age,
 * ADR-40). Aucune clé n'est écrite dans le code ni dans le dépôt (SEC-02). Un nonce aléatoire de 96 bits par
 * objet convient jusqu'à ~2^32 objets par clé : la rotation de la clé de données est à prévoir (à trancher).
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const MAGIE = Buffer.from('SNC1');
const NONCE = 12;
const ETIQUETTE = 16;

export const estChiffre = (octets: Uint8Array): boolean =>
  octets.length >= MAGIE.length + NONCE + ETIQUETTE && MAGIE.equals(Buffer.from(octets.subarray(0, MAGIE.length)));

function verifierCle(cle: Uint8Array): void {
  if (cle.length !== 32) throw new RangeError('clé de données : 32 octets (AES-256)');
}

export function chiffrerObjet(clair: Uint8Array, cle: Uint8Array, identite: string): Uint8Array {
  verifierCle(cle);
  const nonce = randomBytes(NONCE);
  const c = createCipheriv('aes-256-gcm', cle, nonce);
  c.setAAD(Buffer.from(identite));
  const corps = Buffer.concat([c.update(clair), c.final()]);
  return new Uint8Array(Buffer.concat([MAGIE, nonce, corps, c.getAuthTag()]));
}

/** Lève une erreur si la clé, l'identité ou les octets ne correspondent pas : jamais de clair altéré. */
export function dechiffrerObjet(chiffre: Uint8Array, cle: Uint8Array, identite: string): Uint8Array {
  verifierCle(cle);
  if (!estChiffre(chiffre)) throw new Error('objet non chiffré par la plateforme');
  const b = Buffer.from(chiffre);
  const d = createDecipheriv('aes-256-gcm', cle, b.subarray(MAGIE.length, MAGIE.length + NONCE));
  d.setAAD(Buffer.from(identite));
  d.setAuthTag(b.subarray(b.length - ETIQUETTE));
  return new Uint8Array(Buffer.concat([d.update(b.subarray(MAGIE.length + NONCE, b.length - ETIQUETTE)), d.final()]));
}
