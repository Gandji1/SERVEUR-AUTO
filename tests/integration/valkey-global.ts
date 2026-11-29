/**
 * Valkey 9.2.1 réel et éphémère pour les tests (ENG-07 : jamais simulé), image figée par empreinte
 * (versions.lock, ADR-09). Docker Hub étant saturé ici, l'image est tirée du miroir mirror.gcr.io sous la même
 * empreinte : le contenu est identique, garanti par le condensat.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    valkeyUrl: string;
  }
}

const NOM = `souverain-valkey-test-${String(process.pid)}`;

export default function setup(projet: TestProject): () => void {
  if (process.env['SOUVERAIN_VALKEY_URL']) {
    projet.provide('valkeyUrl', process.env['SOUVERAIN_VALKEY_URL']);
    return () => undefined;
  }
  const verrou = readFileSync(new URL('../../versions.lock', import.meta.url), 'utf8');
  const section = /\[valkey\][^[]*?image = (\S+)\s+empreinte = (\S+)/.exec(verrou);
  if (!section?.[1] || !section[2]) throw new Error('versions.lock : section valkey introuvable');
  const image = `${section[1].replace(/^docker\.io\//, 'mirror.gcr.io/')}@${section[2]}`;
  const port = String(30000 + (process.pid % 9000));
  execFileSync(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '--name',
      NOM,
      '-p',
      `127.0.0.1:${port}:6379`,
      image,
      'valkey-server',
      '--save',
      '',
      '--appendonly',
      'no',
    ],
    {
      stdio: 'ignore',
    },
  );
  for (let i = 0; i < 30; i++) {
    try {
      if (execFileSync('docker', ['exec', NOM, 'valkey-cli', 'ping'], { encoding: 'utf8' }).trim() === 'PONG') break;
    } catch {
      /* démarrage en cours */
    }
    execFileSync('sleep', ['1']);
  }
  projet.provide('valkeyUrl', `redis://127.0.0.1:${port}`);
  return () => {
    execFileSync('docker', ['rm', '-f', NOM], { stdio: 'ignore' });
  };
}
