import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/**
 * DAT-07 : SQLite — une seule instance, journal en mode WAL, sauvegarde COHÉRENTE avant toute copie.
 *
 * `VACUUM INTO` écrit un instantané transactionnel de la base (une transaction de lecture : en mode WAL,
 * l'application continue d'écrire pendant la copie) et, contrairement à l'API de sauvegarde en ligne, ne
 * recommence pas quand une autre connexion écrit — une base écrite sans arrêt se sauvegarde quand même.
 * Jamais de copie de fichier brute (elle peut saisir un état à moitié écrit). La restauration est la même
 * opération dans l'autre sens. Toute copie est contrôlée (integrity_check) avant d'être acceptée.
 */
export function sauvegarderSqlite(source: string, cible: string): void {
  if (existsSync(cible)) throw new Error(`la cible existe déjà : ${cible}`);
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    const mode = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
    if (mode !== 'wal') throw new Error(`DAT-07 : la base doit être en mode WAL (mode actuel : ${mode})`);
    db.prepare('VACUUM INTO ?').run(cible);
  } finally {
    db.close();
  }
  controler(cible);
}

/** Restaure une sauvegarde contrôlée vers l'emplacement de la base (application arrêtée), en mode WAL. */
export function restaurerSqlite(sauvegarde: string, cible: string): void {
  if (existsSync(cible)) throw new Error(`la cible existe déjà : ${cible}`);
  controler(sauvegarde);
  const db = new DatabaseSync(sauvegarde, { readOnly: true });
  try {
    db.prepare('VACUUM INTO ?').run(cible);
  } finally {
    db.close();
  }
  const restauree = new DatabaseSync(cible);
  try {
    restauree.exec('PRAGMA journal_mode = WAL');
  } finally {
    restauree.close();
  }
  controler(cible);
}

function controler(chemin: string): void {
  const db = new DatabaseSync(chemin, { readOnly: true });
  try {
    const r = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
    if (r.integrity_check !== 'ok') throw new Error(`base SQLite invalide : ${r.integrity_check}`);
  } finally {
    db.close();
  }
}
