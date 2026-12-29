/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- les inventaires YAML sont des documents libres, construits et modifiés par les essais */
/**
 * Frontal DNS à l'installation (rôle dns, infra/installation) : la configuration dnsdist n'est jamais écrite à la
 * main, elle est calculée par configurationDnsdist (T2-02, DNS-11 : aucune récursion, INF-05 : zones souveraines au
 * réseau local et au DNS chiffré seulement, E-35 : limitation de débit du port 53 public). ENG-08, ENG-01.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { configurationDnsdist } from '../../apps/api/src/domaine/dns-frontal.js';
import { configurationDepuisJson } from '../../apps/api/src/outils/dnsdist-conf.js';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const dossiers: string[] = [];
afterAll(() => {
  for (const d of dossiers) rmSync(d, { recursive: true, force: true });
});
const entree = {
  zonesSouveraines: ['exemple.invalid', 'a.exemple.invalid'],
  zoneAmorcage: 'exemple.invalid',
  reseauxLocaux: ['10.70.8.0/22'],
  secondaires: ['10.60.0.12:53', '10.60.0.13:53'],
  certificat: '/etc/dnsdist/cert.pem',
  cle: '/etc/dnsdist/cle.pem',
  debitParSource: 20,
};

describe('ENG-08 / DNS-11 — dnsdist-conf : le texte installé est celui de configurationDnsdist', () => {
  it('même texte que la fonction pure (octet pour octet) ; ipv6 transmis', () => {
    expect(configurationDepuisJson(JSON.stringify(entree))).toBe(configurationDnsdist(entree));
    expect(configurationDepuisJson(JSON.stringify({ ...entree, ipv6: false }))).toBe(
      configurationDnsdist({ ...entree, ipv6: false }),
    );
  });
  it('refuse une entrée incomplète, mal typée ou dangereuse (la configuration de dnsdist est du code Lua)', () => {
    expect(() => configurationDepuisJson('[]')).toThrow(/objet JSON/);
    expect(() => configurationDepuisJson(JSON.stringify({ ...entree, secondaires: 'x' }))).toThrow(/secondaires/);
    expect(() => configurationDepuisJson(JSON.stringify({ ...entree, debitParSource: '20' }))).toThrow(
      /debitParSource/,
    );
    expect(() =>
      configurationDepuisJson(JSON.stringify({ ...entree, certificat: '/etc/x"; os.execute("id")' })),
    ).toThrow(/chemin invalide/);
    expect(() => configurationDepuisJson(JSON.stringify({ ...entree, secondaires: [] }))).toThrow(/aucun secondaire/);
  });
});

describe('ENG-08 — installateur : le frontal installé est calculé depuis l’inventaire', () => {
  const outil = join(R, 'apps/api/dist/outils/dnsdist-conf.js');
  const node = spawnSync('sh', ['-c', 'command -v node'], { encoding: 'utf8' }).stdout.trim();
  // L'outil compilé (npx tsc -b apps/api) est requis par l'installateur : sans lui l'essai est ignoré, jamais réussi.
  it.skipIf(!existsSync(outil) || node === '')(
    'dnsdist.conf écrit par l’installateur = configurationDnsdist(inventaire)',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'h29-dd-'));
      dossiers.push(dir);
      const racine = join(dir, 'racine');
      mkdirSync(join(racine, 'etc/souverain/secrets'), { recursive: true });
      writeFileSync(join(racine, 'etc/souverain/secrets/cle-api-dns'), 'cle-fournie');
      const inv = parse(readFileSync(`${R}/infra/installation/inventaire.exemple.yaml`, 'utf8')) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- inventaire YAML libre
      const f = join(dir, 'inv.yaml');
      writeFileSync(f, stringify(inv));
      const r = spawnSync(
        'bash',
        [
          `${R}/infra/installation/installer.sh`,
          '--inventaire',
          f,
          '--machine',
          'poly-2',
          '--role',
          'dns',
          '--sans-preflight',
        ],
        {
          encoding: 'utf8',
          env: {
            PATH: process.env['PATH'] ?? '',
            HOME: process.env['HOME'] ?? '',
            SOUVERAIN_RACINE: racine,
            SOUVERAIN_MOTEUR: '/bin/true',
          },
        },
      );
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const ecrit = readFileSync(join(racine, 'etc/souverain/dns/dnsdist.conf'), 'utf8');
      const m = inv['machines'].find((x: { nom: string }) => x.nom === 'poly-2');
      const attendu = configurationDnsdist({
        zonesSouveraines: m.dns.frontal.extensions ?? [],
        zoneAmorcage: inv['domaine'],
        reseauxLocaux: m.dns.frontal.reseaux_locaux,
        secondaires: ['10.60.0.12:53', '10.60.0.13:53'],
        certificat: '/etc/dnsdist/cert.pem',
        cle: '/etc/dnsdist/cle.pem',
        debitParSource: m.dns.frontal.debit_par_source ?? 50,
      });
      expect(ecrit).toBe(attendu);
    },
  );
});
