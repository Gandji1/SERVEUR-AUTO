import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import { verifierChaine } from './audit.js';

/**
 * ADM-06 — ancre hors site du journal d'audit. Les entrées scellées sont recopiées, par segments numérotés
 * (`audit-<premier rang>-<dernier rang>.ndjson`), vers un stockage du SITE DE SAUVEGARDE qui n'admet que l'ajout
 * (un segment existant n'est jamais réécrit). La vérification compare la base à cette copie : elle détecte ce
 * que la chaîne seule ne peut pas voir — une troncature de la fin du journal, ou une réécriture complète
 * rechaînée par quelqu'un qui contrôle la base.
 */
export interface EntrepotAncre {
  lister(): Promise<string[]>;
  lire(nom: string): Promise<string>;
  /** Échoue si le nom existe déjà (ajout seul). */
  ajouter(nom: string, contenu: string): Promise<void>;
}

const NOM = /^audit-(\d{12})-(\d{12})\.ndjson$/;

/** Stockage par dossier (montage du site de sauvegarde) : création exclusive, écriture synchronisée. */
export function entrepotDossier(dossier: string): EntrepotAncre {
  return {
    lister: async () => (await readdir(dossier)).filter((n) => NOM.test(n)).sort(),
    lire: (nom) => readFile(join(dossier, nom), 'utf8'),
    ajouter: async (nom, contenu) => {
      const f = await open(join(dossier, nom), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o444);
      try {
        await f.writeFile(contenu, 'utf8');
        await f.sync();
      } finally {
        await f.close();
      }
    },
  };
}

interface Ligne {
  readonly rang: number;
  readonly contenu: string;
  readonly empreinte: string;
  readonly precedente: string;
}

/** Lignes de la copie ; undefined si un segment est illisible (copie altérée, jamais une exception). */
async function lignesAncrees(e: EntrepotAncre): Promise<Ligne[] | undefined> {
  const lignes: Ligne[] = [];
  try {
    for (const nom of await e.lister())
      for (const l of (await e.lire(nom)).split('\n'))
        if (l !== '') {
          const v = JSON.parse(l) as Partial<Ligne>;
          if (
            typeof v.rang !== 'number' ||
            typeof v.contenu !== 'string' ||
            typeof v.empreinte !== 'string' ||
            typeof v.precedente !== 'string'
          )
            return undefined;
          lignes.push(v as Ligne);
        }
  } catch {
    return undefined;
  }
  return lignes;
}

const rangAncre = async (pool: pg.Pool): Promise<number> =>
  Number((await pool.query<{ r: string }>('SELECT dernier_rang AS r FROM ancre_audit WHERE id = 1')).rows[0]?.r ?? 0);

/** Recopie les entrées scellées non encore ancrées ; renvoie leur nombre. */
export async function ancrer(pool: pg.Pool, e: EntrepotAncre, lot = 5000): Promise<number> {
  const noms = await e.lister();
  const dernier = noms.length === 0 ? 0 : Number(NOM.exec(noms.at(-1) ?? '')?.[2] ?? 0);
  // Copie amputée (segments supprimés sur le site de sauvegarde) : on ne recopie pas en silence.
  if (dernier < (await rangAncre(pool))) throw new Error('ancre hors site amputée : segments manquants');
  const r = await pool.query<{ rang: string; contenu_scelle: string; empreinte: Buffer; empreinte_precedente: Buffer }>(
    `SELECT rang, contenu_scelle, empreinte, empreinte_precedente FROM journal_audit
      WHERE rang IS NOT NULL AND rang > $1 ORDER BY rang LIMIT $2`,
    [dernier, lot],
  );
  if (r.rows.length === 0) return 0;
  const lignes = r.rows.map((l) =>
    JSON.stringify({
      rang: Number(l.rang),
      contenu: l.contenu_scelle,
      empreinte: l.empreinte.toString('hex'),
      precedente: l.empreinte_precedente.toString('hex'),
    }),
  );
  const debut = (r.rows[0]?.rang ?? '').padStart(12, '0');
  const fin = (r.rows.at(-1)?.rang ?? '').padStart(12, '0');
  await e.ajouter(`audit-${debut}-${fin}.ndjson`, `${lignes.join('\n')}\n`);
  await pool.query('UPDATE ancre_audit SET dernier_rang = $1, maj_le = now() WHERE id = 1', [r.rows.at(-1)?.rang]);
  return r.rows.length;
}

export type EcartAncre = { readonly rang: number; readonly motif: 'ancre' | 'troncature' | 'copie' };

/**
 * La copie doit être elle-même une chaîne continue et valide ; chaque rang ancré doit exister en base avec le
 * même contenu et la même empreinte ; la base ne peut pas s'arrêter avant le dernier rang ancré.
 */
export async function verifierAncre(pool: pg.Pool, e: EntrepotAncre): Promise<EcartAncre | null> {
  const ancre = await lignesAncrees(e);
  if (ancre === undefined) return { rang: 0, motif: 'copie' };
  if (ancre.length < (await rangAncre(pool))) return { rang: ancre.length + 1, motif: 'copie' };
  let precedente = '00';
  for (const [i, l] of ancre.entries()) {
    const calcule = createHash('sha256')
      .update(Buffer.concat([Buffer.from(precedente, 'hex'), Buffer.from(l.contenu, 'utf8')]))
      .digest('hex');
    if (l.rang !== i + 1 || l.precedente !== precedente || l.empreinte !== calcule)
      return { rang: l.rang, motif: 'copie' };
    precedente = l.empreinte;
  }
  if (ancre.length === 0) return null;
  const r = await pool.query<{ rang: string; contenu_scelle: string; empreinte: Buffer }>(
    'SELECT rang, contenu_scelle, empreinte FROM journal_audit WHERE rang IS NOT NULL AND rang <= $1 ORDER BY rang',
    [ancre.length],
  );
  const base = new Map(r.rows.map((l) => [Number(l.rang), l]));
  for (const l of ancre) {
    const b = base.get(l.rang);
    if (b === undefined) return { rang: l.rang, motif: 'troncature' };
    if (b.contenu_scelle !== l.contenu || b.empreinte.toString('hex') !== l.empreinte)
      return { rang: l.rang, motif: 'ancre' };
  }
  return null;
}

/**
 * Surveillance périodique (ADM-06) : ancrage, comparaison base ↔ ancre et vérification de la chaîne ; tout écart
 * OU toute panne de l'une de ces étapes est une alerte (jamais avalée en silence).
 */
export async function surveillerAudit(
  pool: pg.Pool,
  e: EntrepotAncre,
  alerter: (message: string, champs?: Record<string, unknown>) => void,
): Promise<void> {
  try {
    await ancrer(pool, e);
  } catch (x) {
    alerter('ancre hors site du journal d’audit en échec', { motif: x instanceof Error ? x.message : 'inconnu' });
  }
  try {
    const ecart = await verifierAncre(pool, e);
    if (ecart !== null) alerter('journal d’audit : écart avec l’ancre hors site', { ...ecart });
    const chaine = await verifierChaine(pool);
    if (chaine !== null) alerter('journal d’audit : chaîne rompue', { ...chaine });
  } catch (x) {
    alerter('vérification du journal d’audit en échec', { motif: x instanceof Error ? x.message : 'inconnu' });
  }
}

/** Dossier de l'ancre ; obligatoire en production. */
export function dossierAncre(env: Readonly<Record<string, string | undefined>>, prod: boolean): string | undefined {
  const d = env['SOUVERAIN_ANCRE_AUDIT'];
  if (d !== undefined && d !== '') return d;
  if (prod) throw new Error('profil prod refusé : SOUVERAIN_ANCRE_AUDIT requis (copie hors site du journal, ADM-06)');
  return undefined;
}
