import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * BAK-04 (E-25 §1-2) — chiffrement AVANT toute sortie du site, par `age` : la grappe ne détient que le
 * DESTINATAIRE (clé publique, écriture seule) ; l'identité (clé privée) qui déchiffre est détenue par le site de
 * sauvegarde et fournie seulement au moment d'une restauration (jamais stockée ici, jamais journalisée).
 */
export interface Chiffreur {
  chiffrer(clair: Uint8Array, destinataire: string): Promise<Uint8Array>;
  dechiffrer(chiffre: Uint8Array, identite: string): Promise<Uint8Array>;
}

export const sha256 = (o: Uint8Array): string => createHash('sha256').update(o).digest('hex');

function executer(argv: readonly string[], entree: Uint8Array): Promise<Uint8Array> {
  return new Promise((ok, ko) => {
    const [cmd, ...args] = argv;
    if (cmd === undefined) {
      ko(new Error('commande vide'));
      return;
    }
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const sortie: Buffer[] = [];
    const erreur: Buffer[] = [];
    p.stdout.on('data', (b: Buffer) => sortie.push(b));
    p.stderr.on('data', (b: Buffer) => erreur.push(b));
    p.on('error', ko);
    p.on('close', (code) => {
      if (code === 0) ok(new Uint8Array(Buffer.concat(sortie)));
      else ko(new Error(`${cmd} : code ${String(code)} ${Buffer.concat(erreur).toString('utf8').slice(0, 200)}`));
    });
    p.stdin.on('error', () => undefined);
    p.stdin.end(entree);
  });
}

/** `age` (binaire exécutable dans le PATH du processus qui sauvegarde ; version à figer dans versions.lock). */
export class ChiffreurAge implements Chiffreur {
  chiffrer(clair: Uint8Array, destinataire: string): Promise<Uint8Array> {
    if (!/^age1[0-9a-z]{58}$/.test(destinataire)) return Promise.reject(new Error('destinataire age invalide'));
    return executer(['age', '-r', destinataire], clair);
  }
  /**
   * L'identité passe par l'entrée standard (`-i -`), jamais par un fichier ni par la ligne de commande ; c'est le
   * chiffré (non secret) qui est posé, un instant, dans un dossier privé.
   */
  async dechiffrer(chiffre: Uint8Array, identite: string): Promise<Uint8Array> {
    const dossier = mkdtempSync(join(tmpdir(), 'sauvegarde-'));
    try {
      const f = join(dossier, 'objet.age');
      writeFileSync(f, chiffre, { mode: 0o600 });
      return await executer(['age', '-d', '-i', '-', f], new TextEncoder().encode(identite));
    } finally {
      rmSync(dossier, { recursive: true, force: true });
    }
  }
}
