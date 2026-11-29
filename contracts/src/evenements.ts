import { Ajv2020 } from 'ajv/dist/2020.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import schema from '../evenements.schema.json' with { type: 'json' };
import { CLE_AUTORISEE, paireSecrete, valeurSecrete } from './secrets.js';

export interface Evenement {
  readonly id: string;
  readonly type: string;
  readonly version: number;
  readonly agregat: { readonly type: string; readonly id: string };
  readonly sequence: number;
  readonly survenuLe: string;
  readonly correlation: string;
  readonly auteur?: string;
  readonly donnees: Readonly<Record<string, unknown>>;
}

const ajv = new Ajv2020({ allErrors: true, strict: true, validateFormats: false });
const validerSchema = ajv.compile(schema);

/** ENG-02, ADM-12 : enveloppe conforme ; aucune clé ni valeur de secret en clair (règles de secrets.ts). */
export function validerEvenement(e: unknown): string[] {
  if (!validerSchema(e)) return (validerSchema.errors ?? []).map((x) => `${x.instancePath || '/'} ${x.message ?? ''}`);
  return fautesDeSecret((e as unknown as Evenement).donnees, '/donnees');
}

function fautesDeSecret(o: unknown, chemin: string): string[] {
  if (typeof o === 'string')
    return valeurSecrete(o) ? [`${chemin} valeur secrète interdite dans un événement (ADM-12)`] : [];
  if (o === null || typeof o !== 'object') return [];
  if (Array.isArray(o)) return o.flatMap((v, i) => fautesDeSecret(v, `${chemin}/${String(i)}`));
  return Object.entries(o).flatMap(([k, v]) => {
    const ici = `${chemin}/${k}`;
    if (!CLE_AUTORISEE.test(k) || valeurSecrete(k)) return [`${ici} clé refusée (ADM-12)`];
    if (paireSecrete(k, v)) return [`${ici} secret interdit dans un événement (ADM-12)`];
    return fautesDeSecret(v, ici);
  });
}

/** INV-07 : un consommateur applique chaque événement au plus une fois, dans l'ordre de séquence par agrégat. */
export class Consommateur {
  private readonly vus = new Set<string>();
  private readonly derniere = new Map<string, number>();

  appliquer(e: Evenement, effet: (e: Evenement) => void): 'applique' | 'doublon' | 'perime' {
    if (this.vus.has(e.id)) return 'doublon';
    const cle = `${e.agregat.type}/${e.agregat.id}`;
    if (e.sequence <= (this.derniere.get(cle) ?? 0)) {
      this.vus.add(e.id);
      return 'perime';
    }
    effet(e);
    this.vus.add(e.id);
    this.derniere.set(cle, e.sequence);
    return 'applique';
  }
}

/**
 * API-06 : signature d'un crochet sortant au format « Standard Webhooks » (spécification ouverte) :
 * en-têtes webhook-id, webhook-timestamp (secondes) et webhook-signature (« v1,<HMAC-SHA-256 base64> » sur
 * « id.horodatage.corps »). L'identifiant est signé : un corps ne peut pas être rejoué sous un autre
 * identifiant. Pendant une rotation, l'en-tête porte une signature par secret valide, séparées par une espace.
 */
export type EntetesCrochet = {
  readonly 'webhook-id': string;
  readonly 'webhook-timestamp': string;
  readonly 'webhook-signature': string;
};

const signature = (secret: Buffer, id: string, t: number, corps: string): string =>
  `v1,${createHmac('sha256', secret)
    .update(`${id}.${String(t)}.${corps}`)
    .digest('base64')}`;

export function signerCrochet(
  secrets: readonly Buffer[],
  id: string,
  corps: string,
  maintenant: number,
): EntetesCrochet {
  if (secrets.length === 0 || secrets.some((s) => s.length < 24))
    throw new Error('secret de crochet absent ou trop court');
  if (!/^[\x21-\x7e]{1,128}$/.test(id) || id.includes('.')) throw new Error('identifiant de message invalide');
  const t = Math.floor(maintenant / 1000);
  return {
    'webhook-id': id,
    'webhook-timestamp': String(t),
    'webhook-signature': secrets.map((s) => signature(s, id, t, corps)).join(' '),
  };
}

export function verifierCrochet(
  secret: Buffer,
  corps: string,
  entetes: Readonly<Record<string, string | undefined>>,
  maintenant: number,
  toleranceS = 300,
): boolean {
  const id = entetes['webhook-id'];
  const brut = entetes['webhook-timestamp'];
  const sig = entetes['webhook-signature'];
  if (id === undefined || sig === undefined || brut === undefined || !/^\d{1,12}$/.test(brut)) return false;
  const t = Number(brut);
  if (Math.abs(Math.floor(maintenant / 1000) - t) > toleranceS) return false;
  const attendu = Buffer.from(signature(secret, id, t, corps));
  return sig.split(' ').some((s) => {
    const b = Buffer.from(s);
    return b.length === attendu.length && timingSafeEqual(b, attendu);
  });
}
