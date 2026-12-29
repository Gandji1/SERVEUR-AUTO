/**
 * Keycloak 26.8.2 réel (E-31), image figée par empreinte (versions.lock, ADR-27). Le conteneur est réutilisé
 * d'une exécution à l'autre (démarrage ≈ 50 s) ; chaque fichier de test crée ses propres realms à noms
 * aléatoires, donc aucune donnée n'est partagée. Le mot de passe d'administration est tiré au hasard à la
 * création du conteneur et conservé dans son étiquette (environnement d'essai seulement).
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    keycloakUrl: string;
    keycloakAdmin: string;
    /** Nom du conteneur Keycloak d'essai (une copie isolée peut en utiliser un autre). */
    keycloakConteneur: string;
  }
}

const NOM = 'souverain-keycloak-test';
const PORT = '38181';

const docker = (...a: string[]): string => execFileSync('docker', a, { encoding: 'utf8' }).trim();

const RACINE = new URL('../../', import.meta.url).pathname;
const SOURCES = join(RACINE, 'infra/identite/extension/src');
const JAR = join(RACINE, 'build/keycloak/souverainnet-keycloak.jar');

function fichiers(d: string): string[] {
  return readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? fichiers(join(d, f)) : [join(d, f)]));
}

/** Construit l'extension (ADM-04, E-32) si ses sources ont changé ; renvoie l'empreinte de l'archive. */
function extension(): string {
  const h = createHash('sha256');
  for (const f of fichiers(SOURCES).sort()) h.update(f).update(readFileSync(f));
  const empreinteSources = h.digest('hex');
  const temoin = `${JAR}.sources`;
  if (!existsSync(JAR) || !existsSync(temoin) || readFileSync(temoin, 'utf8') !== empreinteSources) {
    execFileSync(join(RACINE, 'infra/identite/extension/construire.sh'), { stdio: 'ignore' });
    writeFileSync(temoin, empreinteSources);
  }
  return createHash('sha256').update(readFileSync(JAR)).digest('hex');
}

export default async function setup(projet: TestProject): Promise<void> {
  const ext = extension();
  // Passerelle du réseau Docker par défaut : adresse source des essais lancés depuis l'hôte.
  const mandataire = docker('network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}').trim();
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(mandataire)) throw new Error(`passerelle Docker illisible : ${mandataire}`);
  // Comme en production (infra/identite/keycloak.conf) : X-Forwarded-For n'est lu que depuis le mandataire de
  // confiance — ici la passerelle Docker, par laquelle passent les essais lancés depuis l'hôte (ils simulent
  // ainsi plusieurs adresses). Un client du réseau Docker n'est pas un mandataire : son en-tête est ignoré
  // (vérifié par verrouillage.test.ts).
  const options = ['start-dev', '--proxy-headers=xforwarded', `--proxy-trusted-addresses=${mandataire}/32`];
  // Empreinte des options dans l'étiquette : un conteneur réutilisé reflète toujours les options actuelles.
  const empreinteOptions = createHash('sha256').update(options.join('\n')).digest('hex').slice(0, 16);
  const verrou = readFileSync(new URL('../../versions.lock', import.meta.url), 'utf8');
  const section = /\[keycloak\][^[]*?image = (\S+)\s+empreinte = (\S+)/.exec(verrou);
  if (!section?.[1] || !section[2]) throw new Error('versions.lock : section keycloak introuvable');
  // Réseau sans accès à quay.io : image locale construite par infra/dev/keycloak-local.sh (même version, archive officielle
  // contrôlée par somme). Sans cette variable, l'image figée par empreinte de versions.lock est seule utilisée.
  const image = process.env['SOUVERAIN_KEYCLOAK_IMAGE'] ?? `${section[1]}@${section[2]}`;
  let mdp = '';
  try {
    const etat = docker(
      'inspect',
      '-f',
      '{{.State.Running}} {{.Config.Image}} {{index .Config.Labels "souverain.mdp"}} {{index .Config.Labels "souverain.ext"}} {{index .Config.Labels "souverain.options"}}',
      NOM,
    ).split(' ');
    if (etat[0] === 'true' && etat[1] === image && etat[3] === ext && etat[4] === empreinteOptions) mdp = etat[2] ?? '';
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
      '--label',
      `souverain.ext=${ext}`,
      '--label',
      `souverain.options=${empreinteOptions}`,
      '-v',
      `${JAR}:/opt/keycloak/providers/souverainnet-keycloak.jar:ro`,
      '-p',
      `127.0.0.1:${PORT}:8080`,
      '-e',
      'KC_BOOTSTRAP_ADMIN_USERNAME=admin',
      '-e',
      `KC_BOOTSTRAP_ADMIN_PASSWORD=${mdp}`,
      image,
      ...options,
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
  projet.provide('keycloakConteneur', NOM);
}
