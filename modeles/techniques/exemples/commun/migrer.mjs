// Migrations de base (APP-06) : fichiers `migrations/NNN_nom.sql` appliqués dans l'ordre, chacun dans sa transaction,
// journal `schema_migrations`. Rejouable : une migration déjà appliquée est sautée. Les migrations livrées sont
// COMPATIBLES avec la version antérieure (ajout seulement : colonne nullable, table nouvelle) ; ETAPE_SCHEMA limite
// l'étape maximale, ce qui permet à ce seul code d'exemple de figurer deux versions successives de l'application.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { connecter } from './pgmini.mjs';

const dossier = process.argv[2] ?? join(process.cwd(), 'migrations');
const etape = Number(process.env.ETAPE_SCHEMA ?? '999');
const url = process.env.DATABASE_URL;
if (url === undefined || url === '') {
  console.error('DATABASE_URL absente : migration impossible');
  process.exit(2);
}
const c = await connecter(url);
await c.requete(
  'CREATE TABLE IF NOT EXISTS schema_migrations (nom text PRIMARY KEY, appliquee_le timestamptz NOT NULL DEFAULT now())',
);
const faites = new Set((await c.requete('SELECT nom FROM schema_migrations')).lignes.map((l) => l.nom));
const fichiers = readdirSync(dossier)
  .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
  .sort();
let appliquees = 0;
for (const f of fichiers) {
  if (Number(f.slice(0, 3)) > etape || faites.has(f)) continue;
  // Le protocole étendu n'admet qu'une instruction : le fichier est découpé sur « ; » en fin de ligne.
  const instructions = readFileSync(join(dossier, f), 'utf8')
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter((s) => s !== '' && !/^(--.*\n?)+$/.test(s));
  await c.requete('BEGIN');
  try {
    for (const s of instructions) await c.requete(s);
    await c.requete('INSERT INTO schema_migrations (nom) VALUES ($1)', [f]);
    await c.requete('COMMIT');
  } catch (e) {
    await c.requete('ROLLBACK').catch(() => undefined);
    console.error(`migration ${f} : ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  appliquees++;
  console.log(`migration ${f} appliquée`);
}
console.log(`migrations : ${String(appliquees)} appliquée(s)`);
c.fermer();
