/**
 * Keycloak 26.8.2 réel (E-31), image figée par empreinte (versions.lock, ADR-27). Le conteneur est réutilisé
 * d'une exécution à l'autre (démarrage ≈ 50 s) ; chaque fichier de test crée ses propres realms à noms
 * aléatoires, donc aucune donnée n'est partagée. Le mot de passe d'administration est tiré au hasard à la
 * création du conteneur et conservé dans son étiquette (environnement d'essai seulement).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    keycloakUrl: string;
    keycloakAdmin: string;
  }
}

const NOM = 'souverain-keycloak-test';
const PORT = '38181';

const docker = (...a: string[]): string => execFileSync('docker', a, { encoding: 'utf8' }).trim();

export default async function setup(projet: TestProject): Promise<void> {
  const verrou = readFileSync(new URL('../../versions.lock', import.meta.url), 'utf8');
  const section = /\[keycloak\][^[]*?image = (\S+)\s+empreinte = (\S+)/.exec(verrou);
  if (!section?.[1] || !section[2]) throw new Error('versions.lock : section keycloak introuvable');
  const image = `${section[1]}@${section[2]}`;
  let mdp = '';
  try {
    const etat = docker(
      'inspect',
      '-f',
      '{{.State.Running}} {{.Config.Image}} {{index .Config.Labels "souverain.mdp"}}',
      NOM,
    ).split(' ');
    if (etat[0] === 'true' && etat[1] === image) mdp = etat[2] ?? '';
    else docker('rm', '-f', NOM);
  } catch {
    /* absent */
  }
  if (mdp === '') {
    mdp = randomBytes(12).toString('hex');
    docker(
      'run',
      '-d',
      '--name',
      NOM,
      '--label',
      `souverain.mdp=${mdp}`,
      '-p',
      `127.0.0.1:${PORT}:8080`,
      '-e',
      'KC_BOOTSTRAP_ADMIN_USERNAME=admin',
      '-e',
      `KC_BOOTSTRAP_ADMIN_PASSWORD=${mdp}`,
      image,
      'start-dev',
    );
  }
  const url = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`${url}/realms/master`)).ok) break;
    } catch {
      /* démarrage en cours */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  projet.provide('keycloakUrl', url);
  projet.provide('keycloakAdmin', mdp);
}
