import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import {
  ANNOTATION_SIGNATURE,
  chargeCosign,
  TYPE_CHARGE_COSIGN,
} from '../../../apps/api/src/domaine/signature-image.js';

/**
 * Banc d'essai du registre interne : le VRAI Zot de versions.lock, lancé dans un conteneur nommé au code de l'agent,
 * et de vraies images construites puis poussées. Les clés de signature sont ÉPHÉMÈRES (jamais une clé du MOA).
 */
const RACINE = new URL('../../../', import.meta.url).pathname;
export const ZOT = `ghcr.io/project-zot/zot-linux-amd64@${
  /empreinte = (sha256:[0-9a-f]{64})/.exec(
    execFileSync('awk', ['/^\\[zot\\]/{d=1;next} d&&/^\\[/{exit} d{print}', join(RACINE, 'versions.lock')], {
      encoding: 'utf8',
    }),
  )?.[1] ?? ''
}`;

const sha = (b: Buffer | string): string => `sha256:${createHash('sha256').update(b).digest('hex')}`;

export interface ZotEssai {
  readonly port: number;
  readonly adresse: string;
  arreter(): void;
}

export function demarrerZot(nom: string): ZotEssai {
  const dossier = join(RACINE, 'build', nom);
  mkdirSync(dossier, { recursive: true });
  writeFileSync(
    join(dossier, 'config.json'),
    JSON.stringify({
      distSpecVersion: '1.1.1',
      storage: { rootDirectory: '/var/lib/registry' },
      http: { address: '0.0.0.0', port: '5000' },
      log: { level: 'warn' },
    }),
  );
  spawnSync('docker', ['rm', '-f', nom]);
  execFileSync('docker', [
    'run',
    '-d',
    '--name',
    nom,
    '-p',
    '127.0.0.1::5000',
    '-v',
    `${join(dossier, 'config.json')}:/etc/zot/config.json:ro`,
    ZOT,
    'serve',
    '/etc/zot/config.json',
  ]);
  const port = Number(
    execFileSync('docker', ['port', nom, '5000/tcp'], { encoding: 'utf8' }).trim().split('\n')[0]?.split(':').pop(),
  );
  return {
    port,
    adresse: `127.0.0.1:${String(port)}`,
    arreter: () => {
      spawnSync('docker', ['rm', '-f', nom]);
    },
  };
}

export async function attendreZot(z: ZotEssai): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const r = await envoyer(z, 'GET', '/v2/').catch(() => undefined);
    if (r?.statut === 200) return;
    await new Promise((ok) => setTimeout(ok, 500));
  }
  throw new Error('Zot ne répond pas');
}

function envoyer(
  z: ZotEssai,
  methode: string,
  chemin: string,
  corps?: Buffer,
  entetes: Record<string, string> = {},
): Promise<{ statut: number; entetes: Record<string, string | string[] | undefined>; corps: Buffer }> {
  return new Promise((ok, ko) => {
    const req = request({ host: '127.0.0.1', port: z.port, method: methode, path: chemin, headers: entetes }, (rep) => {
      const m: Buffer[] = [];
      rep.on('data', (b: Buffer) => m.push(b));
      rep.on('end', () => {
        ok({ statut: rep.statusCode ?? 0, entetes: rep.headers, corps: Buffer.concat(m) });
      });
    });
    req.on('error', ko);
    if (corps !== undefined) req.write(corps);
    req.end();
  });
}

async function pousserBlob(z: ZotEssai, depot: string, contenu: Buffer): Promise<string> {
  const d = sha(contenu);
  const debut = await envoyer(z, 'POST', `/v2/${depot}/blobs/uploads/`);
  const lieu = debut.entetes['location'];
  if (debut.statut !== 202 || typeof lieu !== 'string')
    throw new Error(`ouverture du dépôt de blob : ${String(debut.statut)}`);
  const fin = await envoyer(z, 'PUT', `${lieu}${lieu.includes('?') ? '&' : '?'}digest=${d}`, contenu, {
    'content-type': 'application/octet-stream',
    'content-length': String(contenu.length),
  });
  if (fin.statut !== 201) throw new Error(`dépôt de blob : ${String(fin.statut)} ${fin.corps.toString()}`);
  return d;
}

/** Image construite par Docker (Dockerfile lu sur l'entrée standard) puis poussée au Zot d'essai : renvoie l'empreinte. */
export function construireEtPousser(z: ZotEssai, depot: string, etiquette: string, dockerfile: string): string {
  const ref = `${z.adresse}/${depot}:${etiquette}`;
  execFileSync('docker', ['build', '-q', '-t', ref, '-'], { input: dockerfile });
  const sortie = execFileSync('docker', ['push', ref], { encoding: 'utf8' });
  const d = /digest: (sha256:[0-9a-f]{64})/.exec(sortie)?.[1];
  if (d === undefined) throw new Error(`empreinte introuvable : ${sortie}`);
  return d;
}

export function cleEphemere(): { publique: string; privee: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { publique: publicKey.export({ type: 'spki', format: 'pem' }), privee: privateKey };
}

/** Signature au format cosign (simple signing), écrite dans le registre sous l'étiquette `sha256-<hex>.sig`. */
export async function signerImage(
  z: ZotEssai,
  depot: string,
  empreinte: string,
  privee: KeyObject,
  options: { chargePour?: string; referencePour?: string } = {},
): Promise<void> {
  // Comme cosign : « hôte:port/dépôt » dans la charge.
  const charge = chargeCosign(options.referencePour ?? `${z.adresse}/${depot}`, options.chargePour ?? empreinte);
  const signature = createSign('sha256').update(charge).sign(privee).toString('base64');
  const blobCharge = await pousserBlob(z, depot, charge);
  const config = Buffer.from('{}');
  const blobConfig = await pousserBlob(z, depot, config);
  const manifeste = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: blobConfig, size: config.length },
      layers: [
        {
          mediaType: TYPE_CHARGE_COSIGN,
          digest: blobCharge,
          size: charge.length,
          annotations: { [ANNOTATION_SIGNATURE]: signature },
        },
      ],
    }),
  );
  const r = await envoyer(z, 'PUT', `/v2/${depot}/manifests/sha256-${empreinte.slice(7)}.sig`, manifeste, {
    'content-type': 'application/vnd.oci.image.manifest.v1+json',
  });
  if (r.statut !== 201) throw new Error(`dépôt de la signature : ${String(r.statut)} ${r.corps.toString()}`);
}
