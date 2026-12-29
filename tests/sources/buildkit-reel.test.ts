/**
 * APP-05, APP-03 — BuildKit SANS PRIVILÈGES pour de vrai (Docker) : le script, l'environnement et le profil de sécurité sont ceux
 * du Job (objetJobBuildkit), seul le transport change (Docker au lieu de Kubernetes). Le paquet est servi par HTTP (comme l'URL
 * présignée), l'image est poussée dans un registre réel et relue par son étiquette. Non vérifié ici : gVisor, la grappe, le
 * profil Pod Security (voir docs/exploitation/depot-de-code.md). Ignoré si Docker ou les images sont indisponibles.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { etiquettePaquet, objetJobBuildkit } from '../../apps/api/src/domaine/construction-sources.js';
import { tar, tgz } from './outils-paquet.js';

const BUILDKIT = 'mirror.gcr.io/moby/buildkit@sha256:cab936745de5d673465948f1e93ff4d6e372bbe33f218afd3314eba45a6f85a9';
const REGISTRE = 'mirror.gcr.io/library/registry:2';
const docker = (...a: string[]): { code: number; sortie: string } => {
  const r = spawnSync('docker', a, { encoding: 'utf8', timeout: 280_000 });
  return { code: r.status ?? 1, sortie: `${r.stdout}${r.stderr}` };
};
/** Asynchrone : le serveur HTTP du paquet vit dans ce processus, un appel bloquant l'empêcherait de répondre. */
const dockerAsync = (...a: string[]): Promise<{ code: number; sortie: string }> =>
  new Promise((ok) => {
    const p = spawn('docker', a);
    let sortie = '';
    p.stdout.on('data', (d: Buffer) => {
      sortie += d.toString();
    });
    p.stderr.on('data', (d: Buffer) => {
      sortie += d.toString();
    });
    p.on('close', (code) => {
      ok({ code: code ?? 1, sortie });
    });
  });
const dispo = ((): boolean => {
  if (docker('version').code !== 0) return false;
  return (
    docker('image', 'inspect', REGISTRE).code === 0 &&
    docker('image', 'inspect', BUILDKIT.replace(/@.*/, ':v0.23.2-rootless')).code === 0
  );
})();

const paquet = tgz(
  tar([
    { nom: 'projet/Dockerfile', donnees: Buffer.from('FROM scratch\nCOPY bonjour.txt /bonjour.txt\n') },
    { nom: 'projet/bonjour.txt', donnees: Buffer.from('bonjour\n') },
  ]),
);
const sha = createHash('sha256').update(paquet).digest('hex');
let serveur: Server;
let portHttp = 0;
const etat = ((): string => {
  const d = mkdtempSync(join(tmpdir(), 'h44-bk-'));
  mkdirSync(join(d, 'share-buildkit'));
  chmodSync(d, 0o777);
  chmodSync(join(d, 'share-buildkit'), 0o777);
  return d;
})();
const portRegistre = 25_000 + Math.floor(Math.random() * 2000);
const nomRegistre = `h44-registre-${String(process.pid)}`;

beforeAll(async () => {
  if (!dispo) return;
  serveur = createServer((_q, r) => r.end(paquet));
  await new Promise<void>((ok) => serveur.listen(0, '127.0.0.1', ok));
  portHttp = (serveur.address() as AddressInfo).port;
  const r = docker(
    'run',
    '-d',
    '--rm',
    '--name',
    nomRegistre,
    '--network',
    'host',
    '-e',
    `REGISTRY_HTTP_ADDR=127.0.0.1:${String(portRegistre)}`,
    REGISTRE,
  );
  if (r.code !== 0) throw new Error(r.sortie);
  await new Promise((ok) => setTimeout(ok, 1500));
}, 120_000);
afterAll(() => {
  if (!dispo) return;
  serveur.close();
  docker('rm', '-f', nomRegistre);
});

describe.skipIf(!dispo)('APP-05 — construction réelle sous BuildKit sans privilèges', () => {
  it('APP-05 : le Job (script, environnement, profil) construit un paquet tar.gz et pousse l’image, relue par son étiquette', async () => {
    const registreInterne = `127.0.0.1:${String(portRegistre)}`;
    const job = objetJobBuildkit(
      {
        identifiantOrganisation: 'acme',
        depotImage: 'acme/app',
        sha256: sha,
        format: 'tar.gz',
        racine: 'projet',
        dockerfile: 'Dockerfile',
        urlSource: `http://127.0.0.1:${String(portHttp)}/source`,
        tentative: 1,
      },
      {
        image: BUILDKIT,
        espace: 'construction-sources',
        compte: 'constructeur',
        delaiS: 600,
        memoire: '2Gi',
        processeur: '2',
        disque: '5Gi',
        registreHttp: true,
      },
      registreInterne,
      { bancSansGvisor: true },
    );
    const c = (job['spec'] as { template: { spec: { containers: Record<string, unknown>[] } } }).template.spec
      .containers[0] as {
      command: string[];
      env: { name: string; value: string }[];
      securityContext: { capabilities: { add: string[] } };
    };
    const args = [
      'run',
      '--rm',
      '--network',
      'host',
      '--user',
      '1000:1000',
      '--cap-drop',
      'ALL',
      ...c.securityContext.capabilities.add.flatMap((x) => ['--cap-add', x]),
      '--security-opt',
      'seccomp=unconfined',
      '--security-opt',
      'apparmor=unconfined',
      '--read-only',
      '--tmpfs',
      '/tmp',
      '--tmpfs',
      '/travail:mode=1777,exec',
      '-v',
      `${etat}:/home/user/.local`,
      '-v',
      `${etat}/share-buildkit:/home/user/.local/share/buildkit`,
      '--tmpfs',
      '/home/user/.run:mode=1777',
      ...c.env.flatMap((e) => ['-e', `${e.name}=${e.value}`]),
      '--entrypoint',
      c.command[0] ?? 'sh',
      BUILDKIT,
      ...c.command.slice(1),
    ];
    const r = await dockerAsync(...args);
    expect(r.sortie).toMatch(/exporting manifest|pushing/);
    expect(r.code).toBe(0);
    const m = spawnSync(
      'curl',
      [
        '-s',
        '-o',
        '/dev/null',
        '-w',
        '%{http_code}',
        '-H',
        'Accept: application/vnd.oci.image.manifest.v1+json',
        `http://${registreInterne}/v2/acme/app/manifests/${etiquettePaquet(sha)}`,
      ],
      { encoding: 'utf8' },
    );
    expect(m.stdout).toBe('200');
  }, 290_000);

  it('APP-05 : une somme fausse arrête le Job AVANT toute construction', async () => {
    const job = objetJobBuildkit(
      {
        identifiantOrganisation: 'acme',
        depotImage: 'acme/app',
        sha256: '0'.repeat(64),
        format: 'tar.gz',
        racine: 'projet',
        dockerfile: 'Dockerfile',
        urlSource: `http://127.0.0.1:${String(portHttp)}/source`,
        tentative: 2,
      },
      {
        image: BUILDKIT,
        espace: 'construction-sources',
        compte: 'constructeur',
        delaiS: 600,
        memoire: '2Gi',
        processeur: '2',
        disque: '5Gi',
        registreHttp: true,
      },
      `127.0.0.1:${String(portRegistre)}`,
      { bancSansGvisor: true },
    );
    const c = (job['spec'] as { template: { spec: { containers: Record<string, unknown>[] } } }).template.spec
      .containers[0] as { command: string[]; env: { name: string; value: string }[] };
    const r = await dockerAsync(
      'run',
      '--rm',
      '--network',
      'host',
      '--user',
      '1000:1000',
      '--tmpfs',
      '/home/user:mode=1777',
      '--tmpfs',
      '/travail:mode=1777',
      ...c.env.flatMap((e) => ['-e', `${e.name}=${e.value}`]),
      '--entrypoint',
      'sh',
      BUILDKIT,
      '-c',
      c.command[2] ?? '',
    );
    expect(r.code).not.toBe(0);
    expect(r.sortie).not.toMatch(/exporting/);
  }, 120_000);
});
