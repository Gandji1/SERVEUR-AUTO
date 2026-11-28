import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { Client } from './base.js';

export interface EntreeAudit {
  readonly auteur: string;
  readonly action: string;
  readonly ressource: string;
  readonly avant?: unknown;
  readonly apres?: unknown;
  readonly adresse?: string;
}

const MOTS_SECRETS = /(mot_?de_?passe|password|secret|token|jeton|cle_privee|private_?key)/i;

function sansSecret(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(sansSecret);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, MOTS_SECRETS.test(k) ? '[masqué]' : sansSecret(x)]));
}

/** ADM-06 : ajoute une entrée « avant et après sans secrets » au journal chaîné. */
export async function auditer(c: Client, e: EntreeAudit): Promise<void> {
  await c.query(
    'INSERT INTO journal_audit (auteur, action, ressource, avant, apres, adresse) VALUES ($1, $2, $3, $4, $5, $6)',
    [
      e.auteur,
      e.action,
      e.ressource,
      e.avant === undefined ? null : JSON.stringify(sansSecret(e.avant)),
      e.apres === undefined ? null : JSON.stringify(sansSecret(e.apres)),
      e.adresse ?? null,
    ],
  );
}

/** ADM-06 : recalcule la chaîne ; renvoie le numéro de la première entrée altérée, ou null. */
export async function verifierChaine(pool: pg.Pool): Promise<number | null> {
  const r = await pool.query<{
    numero: string;
    id: string;
    auteur: string;
    action: string;
    ressource: string;
    avant: string | null;
    apres: string | null;
    adresse: string | null;
    date_utc: string;
    empreinte_precedente: Buffer;
    empreinte: Buffer;
  }>(`SELECT numero, id, auteur, action, ressource, avant::text AS avant, apres::text AS apres, adresse::text AS adresse,
            to_char(date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date_utc, empreinte_precedente, empreinte
       FROM journal_audit ORDER BY numero`);
  let precedente: Buffer = Buffer.from([0]);
  for (const l of r.rows) {
    const champs = [l.id, l.auteur, l.action, l.ressource, l.avant, l.apres, l.adresse, l.date_utc].filter(
      (x) => x !== null,
    );
    const attendu = createHash('sha256')
      .update(Buffer.concat([precedente, Buffer.from(champs.join('|'), 'utf8')]))
      .digest();
    if (!l.empreinte_precedente.equals(precedente) || !l.empreinte.equals(attendu)) return Number(l.numero);
    precedente = l.empreinte;
  }
  return null;
}
