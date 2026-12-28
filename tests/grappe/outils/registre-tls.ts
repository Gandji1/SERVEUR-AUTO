import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createSign, type KeyObject } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { join } from 'node:path';
import {
  ANNOTATION_SIGNATURE,
  chargeCosign,
  TYPE_CHARGE_COSIGN,
} from '../../../apps/api/src/domaine/signature-image.js';
import { ZOT } from '../../integration/outils/registre-essai.js';

/**
 * Registre interne d'essai de l'admission (SEC-11) : le VRAI Zot de versions.lock, en TLS, sur le réseau Docker de
 * la grappe (les pods et Kyverno le nomment par son nom de conteneur), avec une autorité d'essai ÉPHÉMÈRE que
 * Kyverno prend pour seule confiance — comme le sera l'autorité interne (step-ca) en production. Aucune clé du MOA.
 */
const RACINE = new URL('../../../', import.meta.url).pathname;
const sha = (b: Buffer | string): string => `sha256:${createHash('sha256').update(b).digest('hex')}`;

export interface ZotTls {
  /** Nom du registre tel que les pods le désignent (« conteneur:5000 »). */
  readonly hote: string;
  /** Certificat de l'autorité d'essai (PEM). */
  readonly ca: string;
  /** Adresse joignable depuis l'hôte Docker, pour pousser (« 127.0.0.1:port »). */
  readonly adresse: string;
  readonly port: number;
  arreter(): void;
}

const openssl = (...a: string[]): void => {
  execFileSync('openssl', a, { stdio: 'pipe' });
};

/** Autorité et certificat de serveur d'essai ; réutilisés d'un essai à l'autre (Kyverno n'est pas redémarré pour rien). */
function pki(dossier: string, nom: string): void {
  const f = (n: string): string => join(dossier, n);
  if (existsSync(f('ca.crt')) && existsSync(f('zot.crt')) && existsSync(f('zot.key'))) return;
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
  openssl(
    'req',
    '-x509',
    ...ec,
    '-days',
    '30',
    '-subj',
    '/CN=souverain-essai-ca',
    '-keyout',
    f('ca.key'),
    '-out',
    f('ca.crt'),
  );
  openssl('req', ...ec, '-subj', `/CN=${nom}`, '-keyout', f('zot.key'), '-out', f('zot.csr'));
  writeFileSync(f('ext.cnf'), `subjectAltName=DNS:${nom},IP:127.0.0.1\nbasicConstraints=CA:FALSE\n`);
  openssl(
    'x509',
    '-req',
    '-in',
    f('zot.csr'),
    '-CA',
    f('ca.crt'),
    '-CAkey',
    f('ca.key'),
    '-CAcreateserial',
    '-days',
    '30',
    '-extfile',
    f('ext.cnf'),
    '-out',
    f('zot.crt'),
  );
  chmodSync(f('zot.key'), 0o644);
}

/** Lance Zot (conteneur `nom`) en TLS sur le réseau Docker `reseau` ; le conteneur est recréé à chaque appel. */
export function demarrerZotTls(nom: string, reseau: string): ZotTls {
  const dossier = join(RACINE, 'build', nom);
  mkdirSync(dossier, { recursive: true });
  pki(dossier, nom);
  writeFileSync(
    join(dossier, 'config.json'),
    JSON.stringify({
      distSpecVersion: '1.1.1',
      storage: { rootDirectory: '/var/lib/registry' },
      http: { address: '0.0.0.0', port: '5000', tls: { cert: '/etc/zot/zot.crt', key: '/etc/zot/zot.key' } },
      log: { level: 'warn' },
    }),
  );
  spawnSync('docker', ['rm', '-f', nom]);
  execFileSync('docker', [
    'run',
    '-d',
    '--name',
    nom,
    '--network',
    reseau,
    '-p',
    '127.0.0.1::5000',
    '-v',
    `${dossier}:/etc/zot:ro`,
    ZOT,
    'serve',
    '/etc/zot/config.json',
  ]);
  const port = Number(
    execFileSync('docker', ['port', nom, '5000/tcp'], { encoding: 'utf8' }).trim().split('\n')[0]?.split(':').pop(),
  );
  return {
    hote: `${nom}:5000`,
    ca: readFileSync(join(dossier, 'ca.crt'), 'utf8'),
    adresse: `127.0.0.1:${String(port)}`,
    port,
    arreter: () => {
      spawnSync('docker', ['rm', '-f', nom]);
    },
  };
}

function envoyer(
  z: ZotTls,
  methode: string,
  chemin: string,
  corps?: Buffer,
  entetes: Record<string, string> = {},
): Promise<{ statut: number; entetes: Record<string, string | string[] | undefined>; corps: Buffer }> {
  return new Promise((ok, ko) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: z.port,
        method: methode,
        path: chemin,
        headers: entetes,
        ca: z.ca,
        servername: z.hote.split(':')[0] ?? '',
      },
      (rep) => {
        const m: Buffer[] = [];
        rep.on('data', (b: Buffer) => m.push(b));
        rep.on('end', () => {
          ok({ statut: rep.statusCode ?? 0, entetes: rep.headers, corps: Buffer.concat(m) });
        });
      },
    );
    req.on('error', ko);
    if (corps !== undefined) req.write(corps);
    req.end();
  });
}

export async function attendreZotTls(z: ZotTls): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const r = await envoyer(z, 'GET', '/v2/').catch(() => undefined);
    if (r?.statut === 200) return;
    await new Promise((ok) => setTimeout(ok, 500));
  }
  throw new Error('Zot (TLS) ne répond pas');
}

async function pousserBlob(z: ZotTls, depot: string, contenu: Buffer): Promise<string> {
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

/**
 * Pousse au Zot d'essai une image DÉRIVÉE de `source` (« FROM source », une seule plateforme, sans attestation de
 * construction : Zot refuse un index dont les autres plateformes manquent) sous `depot:etiquette` ; rend son empreinte.
 */
export function pousserImage(z: ZotTls, source: string, depot: string, etiquette: string): string {
  const ref = `${z.adresse}/${depot}:${etiquette}`;
  execFileSync('docker', ['build', '-q', '--provenance=false', '--sbom=false', '-t', ref, '-'], {
    input: `FROM ${source}\n`,
  });
  const sortie = execFileSync('docker', ['push', ref], { encoding: 'utf8' });
  const d = /digest: (sha256:[0-9a-f]{64})/.exec(sortie)?.[1];
  if (d === undefined) throw new Error(`empreinte introuvable : ${sortie}`);
  return d;
}

/** Référence locale (hôte Docker) de l'image poussée par `pousserImage`. */
export const refLocale = (z: ZotTls, depot: string, etiquette: string): string => `${z.adresse}/${depot}:${etiquette}`;

/**
 * Signature au format cosign (simple signing), écrite sous l'étiquette `sha256-<hex>.sig` du dépôt. `chargePour` :
 * la charge signée désigne une AUTRE empreinte (signature d'une autre image).
 */
export async function signerImageTls(
  z: ZotTls,
  depot: string,
  empreinte: string,
  privee: KeyObject,
  options: { chargePour?: string } = {},
): Promise<void> {
  const charge = chargeCosign(depot, options.chargePour ?? empreinte);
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

/** Image construite par Docker (Dockerfile lu sur l'entrée standard) puis poussée au Zot d'essai (TLS) : rend son empreinte. */
export function construireEtPousserTls(z: ZotTls, depot: string, etiquette: string, dockerfile: string): string {
  const ref = `${z.adresse}/${depot}:${etiquette}`;
  execFileSync('docker', ['build', '-q', '--provenance=false', '--sbom=false', '-t', ref, '-'], { input: dockerfile });
  const sortie = execFileSync('docker', ['push', ref], { encoding: 'utf8' });
  const d = /digest: (sha256:[0-9a-f]{64})/.exec(sortie)?.[1];
  if (d === undefined) throw new Error(`empreinte introuvable : ${sortie}`);
  return d;
}
