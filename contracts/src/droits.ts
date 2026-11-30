import { existsSync, readFileSync } from 'node:fs';
import {
  autoriser as evaluer,
  lireTable,
  type Attribution,
  type Cible,
  type Decision,
  type TableDroits,
} from './droits-regles.js';

export * from './droits-regles.js';

// Depuis les sources (src/) comme depuis la compilation (dist/src/) : le fichier est à la racine du paquet.
const SOURCE_TABLE = [new URL('../droits.yaml', import.meta.url), new URL('../../droits.yaml', import.meta.url)].find(
  (u) => existsSync(u),
);
if (SOURCE_TABLE === undefined) throw new Error('contracts/droits.yaml introuvable');
export const TABLE_DROITS: TableDroits = lireTable(readFileSync(SOURCE_TABLE, 'utf8'));

/** ADM-01 : décision sur la table du dépôt (contracts/droits.yaml) par défaut. */
export function autoriser(
  attributions: readonly Attribution[],
  action: string,
  cible: Cible,
  t: TableDroits = TABLE_DROITS,
): Decision {
  return evaluer(attributions, action, cible, t);
}
