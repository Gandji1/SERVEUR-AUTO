/**
 * Accès durable de l'administrateur : comportement de Caddy RÉEL (image locale de la passerelle : Caddy 2 + Coraza + limitation de
 * débit), configuration GÉNÉRÉE par genererConfiguration. INF-05 et SEC-01 : l'hôte du panneau répond aux sources du réseau
 * d'administration et refuse (403) toutes les autres, avant tout relais ; les autres sites ne sont pas touchés. Amont : un serveur
 * HTTP réel. Réseau Docker d'essai (préfixe h52-), supprimé en fin d'essai. NON VÉRIFIÉ : passerelle derrière un répartiteur ou une
 * traduction d'adresse (l'adresse vue serait celle du répartiteur), certificat de la PKI interne réelle (ici : autorité interne de Caddy).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { genererConfiguration, type RoutePasserelle } from '../../apps/api/src/domaine/passerelles.js';

const IMAGE = 'a5-passerelle:essai';
const IMAGE_AMONT = 'mirror.gcr.io/library/python:3.13-slim';
const docker = (args: string[], timeout = 60_000) => spawnSync('docker', args, { encoding: 'utf8', timeout });
const disponible =
  spawnSync('docker', ['image', 'inspect', IMAGE], { encoding: 'utf8' }).status === 0 &&
  spawnSync('docker', ['image', 'inspect', IMAGE_AMONT], { encoding: 'utf8' }).status === 0;

const SOUS_RESEAU = '10.152.52.0/24';
const AUTORISE = '10.152.52.0/29'; // .1 à .6
const IP = { passerelle: '10.152.52.2', admin: '10.152.52.3', amont: '10.152.52.4', dehors: '10.152.52.20' };
const RESEAU = `h52-adm-${String(process.pid)}`;
const T0 = new Date('2026-12-01T00:00:00Z');
const route = (nom: string): RoutePasserelle => ({
  nom,
  amont: `${IP.amont}:8080`,
  enLigneLe: T0,
  niveauCrs: 2,
  websocket: true,
  corpsMaxOctets: 1_048_576,
  debitParMinute: 600,
  actif: true,
});

let dossier = '';
const requete = (depuis: string, hote: string): { statut: string; corps: string } => {
  const r = docker([
    'run',
    '--rm',
    '--network',
    RESEAU,
    '--ip',
    depuis,
    '--add-host',
    `${hote}:${IP.passerelle}`,
    '--name',
    `h52-client-${depuis.split('.').pop() ?? ''}-${String(Date.now())}`,
    IMAGE,
    'curl',
    '-sk',
    '--max-time',
    '10',
    '-w',
    '\n%{http_code}',
    `https://${hote}/`,
  ]);
  const lignes = r.stdout.trimEnd().split('\n');
  return { statut: lignes.pop() ?? '', corps: lignes.join('\n') };
};

describe.skipIf(!disponible)('INF-05, SEC-01 : Caddy réel derrière la liste blanche', () => {
  beforeAll(async () => {
    dossier = mkdtempSync(join(tmpdir(), 'h52-banc-'));
    const c = genererConfiguration([route('admin.exemple.invalid'), route('boutique.exemple.invalid')], [], {
      maintenant: new Date('2026-12-30T00:00:00Z'),
      socketAdmin: '/run/passerelle/admin.sock',
      dossierJournal: '/var/log/passerelle',
      dossierDonnees: '/data',
      certificatsInternes: true,
      accesAdmin: { hote: 'admin.exemple.invalid', reseau: AUTORISE },
    });
    writeFileSync(join(dossier, 'Caddyfile'), c.caddyfile);
    expect(docker(['network', 'create', '--subnet', SOUS_RESEAU, RESEAU]).status).toBe(0);
    expect(
      docker([
        'run',
        '-d',
        '--name',
        `${RESEAU}-amont`,
        '--network',
        RESEAU,
        '--ip',
        IP.amont,
        IMAGE_AMONT,
        'sh',
        '-c',
        'mkdir /w && echo panneau-ok > /w/index.html && cd /w && exec python -m http.server 8080',
      ]).status,
    ).toBe(0);
    const p = docker([
      'run',
      '-d',
      '--name',
      `${RESEAU}-passerelle`,
      '--network',
      RESEAU,
      '--ip',
      IP.passerelle,
      '-v',
      `${dossier}/Caddyfile:/tmp/Caddyfile:ro`,
      IMAGE,
      'sh',
      '-c',
      'mkdir -p /run/passerelle /var/log/passerelle /data && chmod 700 /run/passerelle && exec caddy run --config /tmp/Caddyfile --adapter caddyfile',
    ]);
    expect(p.status, p.stderr).toBe(0);
    // Attente de Caddy (certificat interne émis au premier appel).
    for (let i = 0; i < 60; i += 1) {
      if (requete(IP.admin, 'admin.exemple.invalid').statut === '200') break;
      await new Promise((ok) => setTimeout(ok, 1000));
    }
  }, 180_000);
  afterAll(() => {
    for (const n of ['passerelle', 'amont']) docker(['rm', '-f', `${RESEAU}-${n}`]);
    docker(['network', 'rm', RESEAU]);
    if (dossier !== '') rmSync(dossier, { recursive: true, force: true });
  }, 60_000);

  it('INF-05 : une source du réseau d’administration atteint le panneau (200, amont réel)', () => {
    const r = requete(IP.admin, 'admin.exemple.invalid');
    expect(r.statut).toBe('200');
    expect(r.corps).toContain('panneau-ok');
  }, 60_000);
  it('SEC-01 : une source HORS du réseau reçoit 403, sans que l’amont soit joint', () => {
    const r = requete(IP.dehors, 'admin.exemple.invalid');
    expect(r.statut).toBe('403');
    expect(r.corps).toContain("Accès réservé au réseau d'administration");
    expect(r.corps).not.toContain('panneau-ok');
  }, 60_000);
  it('INF-05 : un autre site de la passerelle n’est pas touché par la liste blanche (200 hors réseau)', () => {
    const r = requete(IP.dehors, 'boutique.exemple.invalid');
    expect(r.statut).toBe('200');
    expect(r.corps).toContain('panneau-ok');
  }, 60_000);
});
