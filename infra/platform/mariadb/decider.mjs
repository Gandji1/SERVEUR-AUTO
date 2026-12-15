// DAT-06 : « MariaDB n'est activée que si un modèle (manifeste) la demande ». Décision prise par la fonction du
// domaine (`mariadbDemandee`, une seule source de vérité) sur les manifestes donnés en arguments (YAML ou JSON,
// un ou plusieurs documents par fichier). Code de sortie : 0 = demandée ; 10 = non demandée ; 2 = erreur (fichier
// illisible, manifeste mal formé) — jamais « non demandée » par défaut, pour qu'une erreur n'écarte pas MariaDB
// sans bruit. Usage : node decider.mjs <manifeste>… (utilisé par `simulation.sh installer-si-demande`).
/* global process */
import { readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
import { mariadbDemandee } from '../../../apps/api/src/domaine/bases-mariadb.ts';

const fichiers = process.argv.slice(2);
if (fichiers.length === 0) {
  process.stderr.write('usage : decider.mjs <manifeste>…\n');
  process.exit(2);
}
const manifestes = [];
for (const f of fichiers) {
  let texte;
  try {
    texte = readFileSync(f, 'utf8');
  } catch {
    process.stderr.write(`manifeste illisible : ${f}\n`);
    process.exit(2);
  }
  for (const d of parseAllDocuments(texte)) {
    if (d.errors.length > 0) {
      process.stderr.write(`manifeste illisible : ${f} : ${d.errors[0]?.message ?? ''}\n`);
      process.exit(2);
    }
    const m = d.toJS();
    if (m === null || typeof m !== 'object' || typeof m.spec !== 'object' || m.spec === null) {
      process.stderr.write(`manifeste sans spec : ${f}\n`);
      process.exit(2);
    }
    manifestes.push(m);
  }
}
const oui = mariadbDemandee(manifestes);
process.stdout.write(oui ? 'MariaDB demandée\n' : 'MariaDB non demandée\n');
process.exit(oui ? 0 : 10);
