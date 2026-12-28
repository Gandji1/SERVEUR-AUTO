/** Banc d'essai du lot de reconstruction (infra/reconstruction) : clé d'essai générée ICI, jamais une vraie clé (ENG-10). */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  lstatSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';

export const RACINE = new URL('../../../', import.meta.url).pathname;
export const OUTIL = join(RACINE, 'infra/reconstruction');
export const COSIGN = join(RACINE, '.outils/bin/cosign');

export interface Resultat {
  code: number;
  sortie: Record<string, unknown>;
  refus: string | null;
}

export function temp(prefixe: string): string {
  return mkdtempSync(join(tmpdir(), `h20-${prefixe}-`));
}

/** Exécute un programme de l'outil (éventuellement une copie mutée) ; rend le code, le JSON de sortie et le code de refus. */
export function lancer(outil: string, programme: string, args: string[], env: Record<string, string> = {}): Resultat {
  const r = spawnSync('python3', ['-I', join(outil, programme), ...args], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      SOUVERAIN_COSIGN: COSIGN,
      COSIGN_PASSWORD: '',
      HOME: tmpdir(),
      ...env,
    },
  });
  const txt = (r.stdout.trim() !== '' ? r.stdout : r.stderr).trim().split('\n').pop() ?? '{}';
  let sortie: Record<string, unknown>;
  try {
    sortie = JSON.parse(txt) as Record<string, unknown>;
  } catch {
    sortie = { brut: r.stdout + r.stderr };
  }
  const refus = typeof sortie['refus'] === 'string' ? sortie['refus'] : null;
  return { code: r.status ?? -1, sortie, refus };
}

export function genererCles(dossier: string, nom = 'cle'): { privee: string; publique: string } {
  mkdirSync(dossier, { recursive: true });
  const r = spawnSync(COSIGN, ['generate-key-pair', '--output-key-prefix', nom], {
    cwd: dossier,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', COSIGN_PASSWORD: '', HOME: tmpdir() },
  });
  if (r.status !== 0) throw new Error(`cosign generate-key-pair : ${r.stderr}`);
  return { privee: join(dossier, `${nom}.key`), publique: join(dossier, `${nom}.pub`) };
}

/** Source d'un lot : toutes les catégories d'AUT-13, contenu variant avec `marque`. */
export function sourceLot(dossier: string, marque: string): string {
  const f = (rel: string, txt: string, exe = false): void => {
    const p = join(dossier, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, txt);
    if (exe) chmodSync(p, 0o755);
  };
  f('versions.lock', `[k3s]\nversion = ${marque}\n`);
  f('image-systeme/ubuntu.img', `image système ${marque}\n`);
  f('images/app.tar', `image conteneur ${marque}\n`);
  f('paquets/miroir.txt', `paquets ${marque}\n`);
  f('outils/installer.sh', `#!/bin/sh\necho ${marque}\n`, true);
  f('procedure/PROCEDURE.md', `procédure ${marque}\n`);
  return dossier;
}

export function fabriquer(
  outil: string,
  source: string,
  sortie: string,
  cle: string,
  o: { version?: string; sequence?: number; domaines?: string } = {},
): Resultat {
  return lancer(outil, 'lot.py', [
    'fabriquer',
    '--source',
    source,
    '--sortie',
    sortie,
    '--version',
    o.version ?? '2.1.0',
    '--sequence',
    String(o.sequence ?? 1),
    '--domaines',
    o.domaines ?? 'd1,d2,d3',
    '--cle-privee',
    cle,
  ]);
}

/** Empreinte de tout un arbre (chemins + contenus) : sert à prouver qu'un refus n'écrit rien. */
export function empreinteArbre(dossier: string): string {
  const h = createHash('sha256');
  if (!existsSync(dossier)) return 'absent';
  const parcourir = (d: string): void => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      const s = lstatSync(p);
      h.update(relative(dossier, p) + (s.isDirectory() ? '/' : ''));
      if (s.isDirectory()) parcourir(p);
      else if (s.isFile()) h.update(readFileSync(p));
    }
  };
  parcourir(dossier);
  return h.digest('hex');
}

export function copier(source: string, dest: string): string {
  cpSync(source, dest, { recursive: true });
  return dest;
}

/** Copie de l'outil dont `fichier` a subi un remplacement exact (mutation) ; échoue si le motif n'existe pas (mutation vide). */
export function muter(fichier: string, motif: string, remplacement: string, depuis: string = OUTIL): string {
  const dest = temp('mutant');
  cpSync(depuis, dest, { recursive: true });
  const p = join(dest, fichier);
  const txt = readFileSync(p, 'utf8');
  if (!txt.includes(motif)) throw new Error(`mutation sans effet : motif absent de ${fichier}`);
  writeFileSync(p, txt.replace(motif, remplacement));
  return dest;
}

export function octetAltere(fichier: string): void {
  const b = readFileSync(fichier);
  const i = Math.floor(b.length / 2);
  b[i] = def(b[i]) ^ 0x01;
  writeFileSync(fichier, b);
}

/** Valeur présente ou échec explicite (remplace l'assertion non nulle). */
export function def<T>(x: T | undefined | null): T {
  if (x === undefined || x === null) throw new Error('valeur attendue absente');
  return x;
}

/** Identité numérique du processus, en texte, pour `docker run --user`. */
export const utilisateur = (): string => String(process.getuid?.() ?? 0) + ':' + String(process.getgid?.() ?? 0);
