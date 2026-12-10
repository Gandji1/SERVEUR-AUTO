/**
 * DNS-01 (D34) : aide d'essai. Charge une liste d'extensions SIGNÉE par la voie réelle (chargerListeExtensions),
 * avec une clé Ed25519 générée à la volée et jamais stockée. Chaque fichier d'essai a sa propre base : la liste
 * chargée ici n'autorise que ses propres créations.
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type pg from 'pg';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { clesDeConfiance } from '../../apps/api/src/domaine/configuration-signee.js';
import { chargerListeExtensions } from '../../apps/api/src/domaine/extensions.js';

export interface Signataire {
  readonly cles: KeyObject[];
  readonly pem: string;
  signer(contenu: Buffer): string;
}

export function signataire(): Signataire {
  const k = generateKeyPairSync('ed25519');
  const pem = k.publicKey.export({ type: 'spki', format: 'pem' });
  return {
    cles: clesDeConfiance([pem]),
    pem,
    signer: (contenu) => sign(null, contenu, k.privateKey).toString('base64'),
  };
}

export const listeExtensions = (extensions: readonly string[]): Buffer =>
  Buffer.from(JSON.stringify({ version: 1, extensions }));

export async function autoriserExtensions(
  pool: pg.Pool,
  extensions: readonly string[],
  s: Signataire = signataire(),
): Promise<void> {
  const contenu = listeExtensions(extensions);
  await transaction(pool, (c) =>
    chargerListeExtensions(
      c,
      { auteur: 'essai:liste-signee', correlation: 'essai-liste-signee' },
      { contenu, signature: s.signer(contenu), cles: s.cles },
    ),
  );
}
