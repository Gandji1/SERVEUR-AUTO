/**
 * SEC-07 — commande de la cérémonie de scellement du compte de secours (docs/securite/secours.md).
 *   SOUVERAIN_PG_MIGRATION=… node apps/api/dist/outils/ceremonie-secours.js "Détenteur 1" … "Détenteur 5"
 * Chaque part n'est affichée qu'à son détenteur, sur un terminal (jamais dans un journal ni un fichier), puis
 * l'écran est effacé avant le détenteur suivant.
 */
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { ceremonie } from '../domaine/secours.js';
import { creerPool } from '../donnees/base.js';

const EFFACER = '\x1b[2J\x1b[3J\x1b[H';

export async function lancer(
  env: Readonly<Record<string, string | undefined>>,
  detenteurs: readonly string[],
  terminal: boolean,
): Promise<void> {
  // Une sortie redirigée (fichier, journal, tube) garderait les parts : refus.
  if (!terminal) throw new Error('la cérémonie exige un terminal interactif (sortie non redirigée)');
  const url = env['SOUVERAIN_PG_MIGRATION'];
  if (url === undefined || url === '') throw new Error("variable d'environnement requise : SOUVERAIN_PG_MIGRATION");
  const pool = creerPool(url, { max: 1 });
  const lecture = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await ceremonie(pool, detenteurs, async (detenteur, part, rang) => {
      await lecture.question(`\nPart ${String(rang)}/5 pour ${detenteur}. Seul ce détenteur regarde l'écran. Entrée…`);
      process.stdout.write(`\n  ${part}\n\nRecopiez-la sur le support scellé, puis Entrée pour effacer l'écran.`);
      await lecture.question('');
      process.stdout.write(EFFACER);
    });
    process.stdout.write(
      'Cérémonie terminée : anciennes parts invalidées, sessions de secours révoquées, audit écrit.\n',
    );
  } finally {
    lecture.close();
    await pool.end();
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  lancer(process.env, process.argv.slice(2), process.stdout.isTTY && process.stdin.isTTY).catch((e: unknown) => {
    process.stderr.write(`cérémonie refusée : ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
