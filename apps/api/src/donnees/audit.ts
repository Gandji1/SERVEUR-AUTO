import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { Client } from './base.js';
import { masquerSecrets } from './json.js';

export interface EntreeAudit {
  readonly auteur: string;
  readonly action: string;
  readonly ressource: string;
  readonly avant?: unknown;
  readonly apres?: unknown;
  readonly adresse?: string;
}

/** ADM-06 : ajoute une entrée « avant et après sans secrets » (scellée ensuite par sceller()). */
export async function auditer(c: Client, e: EntreeAudit): Promise<void> {
  await c.query(
    'INSERT INTO journal_audit (auteur, action, ressource, avant, apres, adresse) VALUES ($1, $2, $3, $4, $5, $6)',
    [
      e.auteur,
      e.action,
      e.ressource,
      e.avant === undefined ? null : JSON.stringify(masquerSecrets(e.avant)),
      e.apres === undefined ? null : JSON.stringify(masquerSecrets(e.apres)),
      e.adresse ?? null,
    ],
  );
}

/** Scelle les entrées validées, dans l'ordre réel de validation (scelleur unique, verrou consultatif). */
export async function sceller(pool: pg.Pool): Promise<number> {
  const r = await pool.query<{ n: number }>('SELECT sceller_audit() AS n');
  return r.rows[0]?.n ?? 0;
}

export type Anomalie = { readonly rang: number; readonly motif: 'chaine' | 'contenu' };

/**
 * ADM-06 : vérification indépendante de la base. Pour chaque entrée scellée, dans l'ordre du rang : le contenu
 * scellé doit correspondre exactement aux colonnes, et l'empreinte à SHA-256(précédente ‖ contenu).
 */
export async function verifierChaine(pool: pg.Pool): Promise<Anomalie | null> {
  const r = await pool.query<{
    rang: string;
    contenu_scelle: string;
    empreinte_precedente: Buffer;
    empreinte: Buffer;
    id: string;
    auteur: string;
    action: string;
    ressource: string;
    avant: unknown;
    apres: unknown;
    adresse: string | null;
    date_utc: string;
  }>(`SELECT rang, contenu_scelle, empreinte_precedente, empreinte, id, auteur, action, ressource, avant, apres,
             host(adresse) AS adresse, to_char(date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date_utc
        FROM journal_audit WHERE rang IS NOT NULL ORDER BY rang`);
  let precedente: Buffer = Buffer.from([0]);
  let attenduRang = 1;
  for (const l of r.rows) {
    const rang = Number(l.rang);
    if (rang !== attenduRang || !l.empreinte_precedente.equals(precedente)) return { rang, motif: 'chaine' };
    const calcule = createHash('sha256')
      .update(Buffer.concat([precedente, Buffer.from(l.contenu_scelle, 'utf8')]))
      .digest();
    if (!l.empreinte.equals(calcule)) return { rang, motif: 'chaine' };
    const scelle = JSON.parse(l.contenu_scelle) as Record<string, unknown>;
    const colonnes = {
      id: l.id,
      auteur: l.auteur,
      action: l.action,
      ressource: l.ressource,
      avant: l.avant,
      apres: l.apres,
      adresse: l.adresse,
      date: l.date_utc,
    };
    if (JSON.stringify(Object.entries(scelle).sort()) !== JSON.stringify(Object.entries(colonnes).sort()))
      return { rang, motif: 'contenu' };
    precedente = l.empreinte;
    attenduRang += 1;
  }
  return null;
}
