/**
 * Garage RÉEL à une seule instance, en docker local (T2-13, APP-07) : même image figée par empreinte que la grappe
 * (versions.lock, ADR-07, tirée du miroir), même région S3 (« souverain »). Une instance suffit pour éprouver un
 * client S3 ; la réplication à trois (DAT-09) est éprouvée par tests/grappe/objets.test.ts. Les secrets du banc sont
 * tirés au hasard à chaque exécution et ne servent qu'à ce conteneur.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const REGION_GARAGE = 'souverain';

const docker = (...a: string[]): { status: number | null; sortie: string } => {
  const r = spawnSync('docker', a, { encoding: 'utf8' });
  return { status: r.status, sortie: `${r.stdout}${r.stderr}` };
};

export interface GarageLocal {
  /** Adresse S3 jointe depuis l'hôte (S3_ENDPOINT). */
  readonly endpoint: string;
  /** Crée un compartiment privé et une clé qui n'a accès qu'à lui. */
  creer(nom: string): { bucket: string; accessKey: string; secretKey: string };
  arreter(): void;
}

export async function demarrerGarage(prefixe: string): Promise<GarageLocal> {
  const verrou = readFileSync(new URL('../../versions.lock', import.meta.url), 'utf8');
  const empreinte = /\[garage\][^[]*?empreinte = (\S+)/.exec(verrou)?.[1];
  if (empreinte === undefined) throw new Error('versions.lock : section garage introuvable');
  const image = `mirror.gcr.io/dxflrs/garage@${empreinte}`;
  const nom = `${prefixe}-garage-${randomBytes(3).toString('hex')}`;
  const dossier = mkdtempSync(join(tmpdir(), `${prefixe}-garage-`));
  chmodSync(dossier, 0o755);
  const config = join(dossier, 'garage.toml');
  writeFileSync(
    config,
    [
      'metadata_dir = "/var/lib/garage/meta"',
      'data_dir = "/var/lib/garage/data"',
      'db_engine = "sqlite"',
      'replication_factor = 1',
      'rpc_bind_addr = "0.0.0.0:3901"',
      `rpc_secret = "${randomBytes(32).toString('hex')}"`,
      '[s3_api]',
      `s3_region = "${REGION_GARAGE}"`,
      'api_bind_addr = "0.0.0.0:3900"',
      '[admin]',
      'api_bind_addr = "127.0.0.1:3903"',
      '',
    ].join('\n'),
  );
  chmodSync(config, 0o644);
  const lancement = docker('pull', '-q', image);
  if (lancement.status !== 0) throw new Error(`garage : image indisponible : ${lancement.sortie.slice(-300)}`);
  const r = docker('run', '-d', '--name', nom, '-p', '127.0.0.1::3900', '-v', `${config}:/etc/garage.toml:ro`, image);
  if (r.status !== 0) throw new Error(`garage : docker run : ${r.sortie.slice(-300)}`);
  const garage = (...a: string[]): string =>
    execFileSync('docker', ['exec', nom, '/garage', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const arreter = (): void => {
    docker('rm', '-f', nom);
    rmSync(dossier, { recursive: true, force: true });
  };
  try {
    let id = '';
    for (let i = 0; i < 60 && id === ''; i++) {
      const s = docker('exec', nom, '/garage', 'node', 'id', '-q');
      id = s.status === 0 ? (/^([0-9a-f]{64})/m.exec(s.sortie)?.[1] ?? '') : '';
      if (id === '') await new Promise((ok) => setTimeout(ok, 500));
    }
    if (id === '') throw new Error('garage : instance non prête');
    // `node id` répond avant que le RPC n'écoute (sous charge : « Connection refused » au `layout assign`). On attend
    // l'écoute réelle : `garage status` doit réussir, et chaque commande de disposition est relancée, de façon bornée
    // (60 × 500 ms), tant que l'erreur est celle d'un RPC pas encore prêt. Toute autre erreur est levée aussitôt.
    const rpcPret = (e: unknown): boolean => /connection refused|connection reset|timed out|not ready/i.test(String(e));
    const reessayer = async (commande: () => string): Promise<string> => {
      for (let i = 0; ; i++) {
        try {
          return commande();
        } catch (e) {
          const stderr = (e as { stderr?: Buffer | string } | null)?.stderr;
          const texte = `${e instanceof Error ? e.message : ''} ${typeof stderr === 'string' ? stderr : (stderr?.toString() ?? '')}`;
          if (i >= 59 || !rpcPret(texte)) throw e;
          await new Promise((ok) => setTimeout(ok, 500));
        }
      }
    };
    await reessayer(() => garage('status'));
    await reessayer(() => garage('layout', 'assign', id, '-z', 'zone-1', '-c', '500M'));
    await reessayer(() => garage('layout', 'apply', '--version', '1'));
    const port = /:(\d+)\s*$/m.exec(docker('port', nom, '3900/tcp').sortie)?.[1] ?? '';
    const endpoint = `http://127.0.0.1:${port}`;
    // La disposition prend effet après quelques instants : on attend une réponse S3 (403 sans signature suffit).
    for (let i = 0; i < 60; i++) {
      const rep = await fetch(endpoint).then(
        (x) => x.status,
        () => 0,
      );
      if (rep !== 0) break;
      await new Promise((ok) => setTimeout(ok, 500));
    }
    return {
      endpoint,
      creer: (n) => {
        const sortie = garage('key', 'create', `cle-${n}`);
        const accessKey = /GK[0-9a-f]+/.exec(sortie)?.[0] ?? '';
        const secretKey = /Secret key:\s+([0-9a-f]{64})/.exec(sortie)?.[1] ?? '';
        if (accessKey === '' || secretKey === '') throw new Error('garage : clé illisible');
        garage('bucket', 'create', `c-${n}`);
        garage('bucket', 'allow', '--read', '--write', `c-${n}`, '--key', `cle-${n}`);
        return { bucket: `c-${n}`, accessKey, secretKey };
      },
      arreter,
    };
  } catch (e) {
    arreter();
    throw e;
  }
}
