import { Ajv2020 } from 'ajv/dist/2020.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import schema from '../evenements.schema.json' with { type: 'json' };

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
const MOTS_SECRETS = /(mot_?de_?passe|password|secret|token|jeton|cle_privee|private_?key)/i;

/** ENG-02, ADM-12 : enveloppe conforme et aucune donnée nommée comme un secret. */
export function validerEvenement(e: unknown): string[] {
  if (!validerSchema(e)) return (validerSchema.errors ?? []).map((x) => `${x.instancePath || '/'} ${x.message ?? ''}`);
  const secrets = clesProfondes((e as unknown as Evenement).donnees).filter((k) => MOTS_SECRETS.test(k));
  return secrets.map((k) => `/donnees/${k} secret interdit dans un événement (ADM-12)`);
}

function clesProfondes(o: unknown, prefixe = ''): string[] {
  if (o === null || typeof o !== 'object') return [];
  return Object.entries(o).flatMap(([k, v]) => [prefixe + k, ...clesProfondes(v, `${prefixe}${k}/`)]);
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
 * API-06 : signature d'un crochet sortant. En-tête « Souverain-Signature: t=<secondes>,v1=<hmac-sha256 hex> »
 * calculé sur « <t>.<corps> ». Le destinataire refuse une signature fausse ou plus vieille que la tolérance.
 */
export function signerCrochet(secret: string, corps: string, maintenant: number): string {
  const t = Math.floor(maintenant / 1000);
  return `t=${String(t)},v1=${createHmac('sha256', secret)
    .update(`${String(t)}.${corps}`)
    .digest('hex')}`;
}

export function verifierCrochet(
  secret: string,
  corps: string,
  entete: string,
  maintenant: number,
  toleranceS = 300,
): boolean {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(entete);
  if (m?.[1] === undefined || m[2] === undefined) return false;
  const t = Number(m[1]);
  if (Math.abs(Math.floor(maintenant / 1000) - t) > toleranceS) return false;
  const attendu = createHmac('sha256', secret)
    .update(`${String(t)}.${corps}`)
    .digest();
  return timingSafeEqual(attendu, Buffer.from(m[2], 'hex'));
}
