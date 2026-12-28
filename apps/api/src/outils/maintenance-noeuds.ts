import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { evaluerRetrait, evaluerSante, planifierMiseAJour, repliquesReconstruites } from '@souverainnet/contracts';
import { grappeKubectl, type ActionsMachine } from '../infra/maintenance-kubectl.js';

/**
 * CLU-05, CLU-06 — aide à la décision de l'exploitant, SANS effet sur la grappe : lit l'état réel par kubectl et
 * dit si une vidange ou un retrait est permis (quorum etcd, quorum d'écriture des répliques, réserve), si les
 * répliques d'un nœud sont reconstruites, et dans quel ordre se déroulerait une mise à jour progressive.
 * Les gestes (cordon, vidange, retrait, mise à jour) passent par le plan de contrôle (actions `vidanger`,
 * `retirer`, gardées par les mêmes règles) ou par `retirerNoeud` / `deroulerMiseAJour` de
 * contracts/src/maintenance-noeuds.ts avec les actions de la machine fournies par l'exploitation.
 *
 * Usage : maintenance-noeuds etat | evaluer <nœud> vidange|retrait | reconstruit <nœud> | plan
 * Environnement : KUBECTL (défaut « kubectl »), KUBECONFIG. Code de sortie 0 : permis ; 1 : refusé ; 2 : usage.
 */
const execP = promisify(execFile);
const PAS_DE_GESTE: ActionsMachine = {
  mettreAJour: () => Promise.reject(new Error('lecture seule')),
  revenir: () => Promise.reject(new Error('lecture seule')),
  revoquer: () => Promise.reject(new Error('lecture seule')),
  retirer: () => Promise.reject(new Error('lecture seule')),
  effacer: () => Promise.reject(new Error('lecture seule')),
  ecrituresPerdues: () => Promise.reject(new Error('lecture seule')),
};

export async function lancer(
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  ecrire: (t: string) => void,
): Promise<number> {
  const kubectl = env['KUBECTL'] ?? 'kubectl';
  const porte = grappeKubectl({
    kubectl: async (a) => (await execP(kubectl, [...a], { maxBuffer: 256 * 1024 * 1024 })).stdout,
    machine: PAS_DE_GESTE,
  });
  const [cmd, noeud, mode] = args;
  if (cmd === 'etat') {
    const e = await porte.etat();
    const motifs = evaluerSante(e);
    ecrire(`${JSON.stringify({ noeuds: e.noeuds.length, groupes: e.groupes, motifs }, null, 2)}\n`);
    return motifs.length === 0 ? 0 : 1;
  }
  if (cmd === 'plan') {
    const e = await porte.etat();
    ecrire(
      `${planifierMiseAJour(e.noeuds)
        .map((p) => `${p.domaine}\t${p.noeud}`)
        .join('\n')}\n`,
    );
    return 0;
  }
  if (cmd === 'reconstruit' && noeud !== undefined) {
    const ok = repliquesReconstruites(await porte.etat(), noeud);
    ecrire(ok ? 'reconstruites\n' : 'non reconstruites\n');
    return ok ? 0 : 1;
  }
  if (cmd === 'evaluer' && noeud !== undefined && (mode === 'vidange' || mode === 'retrait')) {
    const refus = evaluerRetrait(await porte.etat(), noeud, mode);
    ecrire(refus.length === 0 ? 'permis\n' : `${refus.map((r) => `REFUSÉ ${r.code} : ${r.detail}`).join('\n')}\n`);
    return refus.length === 0 ? 0 : 1;
  }
  ecrire('usage : maintenance-noeuds etat | evaluer <nœud> vidange|retrait | reconstruit <nœud> | plan\n');
  return 2;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  lancer(process.env, process.argv.slice(2), (t) => process.stdout.write(t))
    .then((c) => process.exit(c))
    .catch((e: unknown) => {
      process.stderr.write(`maintenance-noeuds : ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(2);
    });
}
