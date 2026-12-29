/**
 * Outils communs aux essais du client de bureau (clients/agent, T4-03 et T4-04) : lancer la chaîne Go du dépôt,
 * construire les exécutables et les paquets, fabriquer clés et configurations d'ESSAI (jamais de clé réelle, ENG-10).
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const RACINE = new URL('../../../', import.meta.url).pathname.replace(/\/$/, '');
export const MODULE = join(RACINE, 'clients/agent');
const GO_ENV = { ...process.env, GOTOOLCHAIN: 'local', CGO_ENABLED: '0', GOFLAGS: '-mod=readonly' };

export function go(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {},
): SpawnSyncReturns<string> {
  return spawnSync('go', args, {
    cwd: opts.cwd ?? MODULE,
    env: { ...GO_ENV, ...opts.env },
    encoding: 'utf8',
    timeout: opts.timeout ?? 600_000,
    maxBuffer: 64 << 20,
  });
}

export function lancer(
  cmd: string,
  args: string[],
  opts: {
    cwd?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    input?: string | undefined;
    timeout?: number | undefined;
  } = {},
): SpawnSyncReturns<string> {
  return spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    input: opts.input,
    encoding: 'utf8',
    timeout: opts.timeout ?? 300_000,
    maxBuffer: 64 << 20,
  });
}

export function dossierEssai(prefixe: string): string {
  const d = mkdtempSync(join(tmpdir(), `${prefixe}-`));
  return d;
}

/** Version de Go figée par versions.lock (ADR-15). */
export function versionGoFigee(): string {
  const t = readFileSync(join(RACINE, 'versions.lock'), 'utf8');
  const m = /^\[go\]\n(?:(?!\[).*\n)*?version = (\S+)/m.exec(t);
  return m?.[1] ?? '';
}

/** Compile un exécutable de l'agent (statique, sans symboles) pour une plateforme, à une version donnée. */
export function construire(
  cmd: 'souverain-agent' | 'souverain-signer' | 'essai-banc',
  sortie: string,
  opts: { version?: string; goos?: string; goarch?: string } = {},
): void {
  const ldflags = opts.version
    ? `-s -w -X souverainnet/clients/agent/internal/version.Courante=${opts.version}`
    : '-s -w';
  const r = go(['build', '-trimpath', '-buildvcs=false', '-ldflags', ldflags, '-o', sortie, `./cmd/${cmd}`], {
    env: { GOOS: opts.goos ?? 'linux', GOARCH: opts.goarch ?? 'amd64' },
  });
  if (r.status !== 0) throw new Error(`construction de ${cmd} : ${r.stderr}`);
}

export interface Essais {
  dossier: string;
  signer: string;
  clePrivee: string;
  clePublique: string;
}

/** Fabrique, dans un dossier d'essai, une paire de clés d'ESSAI et l'outil de signature. */
export function preparerSignature(): Essais {
  const dossier = dossierEssai('agent-sig');
  const signer = join(dossier, 'souverain-signer');
  construire('souverain-signer', signer);
  const prefixe = join(dossier, 'cle');
  const r = lancer(signer, ['cle-essai', '-essai', '-sortie', prefixe]);
  if (r.status !== 0) throw new Error(r.stderr);
  return { dossier, signer, clePrivee: `${prefixe}.pem`, clePublique: `${prefixe}.pub.pem` };
}

/** Configuration d'essai valide (mêmes champs que clients/agent/internal/config), signée par la clé d'essai. */
export function ecrireConfiguration(
  e: Essais,
  extensions: string[],
  serie = 1,
  extra: Record<string, unknown> = {},
): { fichier: string; signature: string } {
  const pub = readFileSync(e.clePublique, 'utf8');
  const doc = {
    version: 1,
    serie,
    emis: '2026-12-29T00:00:00Z',
    extensions,
    resolveurs: [{ id: 'p1', url: 'https://203.0.113.1/dns-query', portee: 'mondial' }],
    racines: [],
    cles_configuration: [pub],
    cles_mise_a_jour: [pub],
    revocations: { versions: [], intermediaires: [], cles_noeuds: [] },
    sonde: { origines: ['https://acces.exemple.test'] },
    ...extra,
  };
  mkdirSync(e.dossier, { recursive: true });
  const fichier = join(e.dossier, `configuration-${String(serie)}.json`);
  writeFileSync(fichier, JSON.stringify(doc));
  const r = lancer(e.signer, ['signer', '-fichier', fichier, '-cle', e.clePrivee]);
  if (r.status !== 0) throw new Error(r.stderr);
  return { fichier, signature: `${fichier}.sig` };
}

/** Lance construire.sh pour une cible et rend sa sortie. */
export function construirePaquets(
  e: Essais,
  cible: string,
  sortie: string,
  conf: { fichier: string; signature: string },
  extra: string[] = [],
): SpawnSyncReturns<string> {
  return lancer(
    'bash',
    [
      join(MODULE, 'paquets/construire.sh'),
      '--cible',
      cible,
      '--version',
      '1.0.0',
      '--sortie',
      sortie,
      '--cles',
      e.clePublique,
      '--configuration',
      conf.fichier,
      '--signature',
      conf.signature,
      '--url-configuration',
      'https://acces.exemple.test/configuration.json',
      '--url-mise-a-jour',
      'https://acces.exemple.test/agent/manifeste.json',
      ...extra,
    ],
    { env: { ...process.env, GOTOOLCHAIN: 'local', SOURCE_DATE_EPOCH: '1767225600' }, timeout: 600_000 },
  );
}
