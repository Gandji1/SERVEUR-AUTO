/**
 * Mise en place globale des tests d'intégration (ENG-06, ENG-07 : services réels éphémères, jamais simulés) :
 * PostgreSQL 18.6, image figée par empreinte (versions.lock, ADR-04). Sans Docker, la suite échoue.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    pgUrl: string;
  }
}

const NOM = `souverain-pg-test-${String(process.pid)}`;

export default function setup(projet: TestProject): () => void {
  if (process.env['SOUVERAIN_PG_URL']) {
    projet.provide('pgUrl', process.env['SOUVERAIN_PG_URL']);
    return () => undefined;
  }
  const verrou = readFileSync(new URL('../../versions.lock', import.meta.url), 'utf8');
  const section = /\[postgresql\][^[]*?image = (\S+)\s+empreinte = (\S+)/.exec(verrou);
  if (!section?.[1] || !section[2]) throw new Error('versions.lock : section postgresql introuvable');
  const image = `${section[1]}@${section[2]}`;
  const port = String(40000 + (process.pid % 20000));
  execFileSync(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '--name',
      NOM,
      '-p',
      `127.0.0.1:${port}:5432`,
      image,
      'bash',
      '-c',
      'echo essai > /tmp/pw && initdb -D /tmp/d -U postgres --encoding=UTF8 --locale=C --auth-local=trust --auth-host=scram-sha-256 --pwfile=/tmp/pw >/dev/null && echo "host all all 0.0.0.0/0 scram-sha-256" >> /tmp/d/pg_hba.conf && exec postgres -D /tmp/d -c listen_addresses="*" -c timezone=UTC -c fsync=on -c cluster_name=souverain-essai',
    ],
    { stdio: 'ignore' },
  );
  for (let i = 0; i < 60; i++) {
    try {
      execFileSync('docker', ['exec', NOM, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'], { stdio: 'ignore' });
      break;
    } catch {
      execFileSync('sleep', ['1']);
    }
  }
  projet.provide('pgUrl', `postgres://postgres:essai@127.0.0.1:${port}/postgres`);
  return () => {
    execFileSync('docker', ['rm', '-f', NOM], { stdio: 'ignore' });
  };
}
