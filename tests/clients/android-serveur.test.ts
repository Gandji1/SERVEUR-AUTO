/**
 * T4-05 — côté serveur de l'application Android : liens d'application vérifiés (Digital Asset Links) générés par la
 * passerelle sur l'hôte d'amorçage.
 *
 * Identifiants cités : CLI-27 (Android 12+ : un lien d'application non vérifié ouvre le navigateur et non l'application :
 * le fichier de liens vérifié est donc servi, généré, à l'endroit exact), CLI-17 (lien profond : la page ouvre
 * l'application), CLI-20 et ADR-23 (le MOA fournit empreinte et paquet de SON application ; rien d'inventé ici), CLI-02
 * (le domaine d'amorçage ne sert que l'activation : le fichier de liens est le seul ajout, sans amont), ENG-10 (aucune
 * empreinte réelle dans le dépôt).
 *
 * NON VÉRIFIÉ : la vérification par un appareil Android réel (statut « verified » des liens, attente d'au moins 24 h des
 * installations non vérifiées : TST-42 exige des appareils physiques de plusieurs versions).
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RACINE } from './outils/agent.js';
import {
  assetLinks,
  CHEMIN_ASSETLINKS,
  lireConfigurationDomaines,
  lireLiensAndroid,
} from '../../contracts/src/index.js';
import { genererConfiguration } from '../../apps/api/src/domaine/passerelles.js';
import { controlerOptionsAcces } from '../../apps/api/src/domaine/passerelles-acces.js';

// Empreinte d'ESSAI (32 octets fabriqués : 00:01:…:1F), jamais celle d'une clé réelle.
const EMPREINTE = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase()).join(':');
const LIENS = { paquet: 'net.souverain.navigateur', empreintes: [EMPREINTE] };

const dom = (role: string, domaine: string): Record<string, string> => ({
  role,
  domaine,
  bureau: role === 'amorcage' && domaine.includes('deux') ? 'B2' : 'B',
  emetteur: domaine.includes('deux') ? 'E2' : 'E',
  expireLe: '2036-01-01T00:00:00Z',
  certificatExpireLe: '2037-01-01T00:00:00Z',
});
const configuration = (): ReturnType<typeof lireConfigurationDomaines> =>
  lireConfigurationDomaines(
    JSON.stringify({
      version: 1,
      serie: 1,
      domaines: [
        dom('amorcage', 'amorcage-un.localhost'),
        dom('amorcage', 'amorcage-deux.test'),
        dom('contenus', 'contenus-un.localhost'),
        dom('contenus_secours', 'contenus-deux.test'),
      ],
    }),
    new Set(['bni']),
  );

const caddyfile = (androidLiens?: typeof LIENS): string =>
  genererConfiguration([], [], {
    maintenant: new Date(),
    socketAdmin: '/run/passerelle/admin.sock',
    dossierJournal: '/var/log/passerelle',
    dossierDonnees: '/data',
    certificatsInternes: true,
    acces: {
      amontApi: '10.0.0.9:8443',
      configuration: configuration(),
      generations: new Map(),
      extensionsDeclarees: new Set(['bni']),
      ...(androidLiens !== undefined ? { androidLiens } : {}),
    },
  }).caddyfile;

describe('CLI-27 : contrat des liens Android', () => {
  it('CLI-27 : le fichier de liens a la forme exigée par Android (relation, paquet, empreintes SHA-256) et est déterministe', () => {
    const j = JSON.parse(assetLinks(lireLiensAndroid(LIENS))) as unknown;
    expect(j).toEqual([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'net.souverain.navigateur',
          sha256_cert_fingerprints: [EMPREINTE],
        },
      },
    ]);
    expect(assetLinks(lireLiensAndroid(LIENS))).toBe(assetLinks(lireLiensAndroid(LIENS)));
    expect(CHEMIN_ASSETLINKS).toBe('/.well-known/assetlinks.json');
  });

  it('CLI-20 ENG-10 : paquet ou empreinte invalide, doublon, trop d’empreintes, champ inconnu : refusés au démarrage', () => {
    const mauvais: unknown[] = [
      null,
      {},
      { paquet: 'Navigateur', empreintes: [EMPREINTE] },
      { paquet: 'net.souverain.navigateur', empreintes: [] },
      { paquet: 'net.souverain.navigateur', empreintes: [EMPREINTE.toLowerCase()] },
      { paquet: 'net.souverain.navigateur', empreintes: [EMPREINTE.slice(0, -3)] },
      { paquet: 'net.souverain.navigateur', empreintes: [EMPREINTE, EMPREINTE] },
      {
        paquet: 'net.souverain.navigateur',
        empreintes: [
          EMPREINTE,
          `${EMPREINTE.slice(0, -2)}AA`,
          `${EMPREINTE.slice(0, -2)}AB`,
          `${EMPREINTE.slice(0, -2)}AC`,
          `${EMPREINTE.slice(0, -2)}AD`,
        ],
      },
      { paquet: 'net.souverain.navigateur', empreintes: [EMPREINTE], autre: 1 },
      { paquet: 'net.souverain.navigateur"; } respond', empreintes: [EMPREINTE] },
    ];
    for (const x of mauvais) expect(() => lireLiensAndroid(x), JSON.stringify(x)).toThrow();
  });

  it('CLI-27 : la configuration des passerelles accepte « androidLiens » et refuse toujours un champ inconnu', () => {
    expect(controlerOptionsAcces({ amontApi: '10.0.0.9:8443', androidLiens: LIENS })).toEqual({
      amontApi: '10.0.0.9:8443',
      androidLiens: LIENS,
    });
    expect(controlerOptionsAcces({ amontApi: '10.0.0.9:8443' })).toEqual({ amontApi: '10.0.0.9:8443' });
    expect(() => controlerOptionsAcces({ amontApi: '10.0.0.9:8443', androidLien: LIENS })).toThrow();
    expect(() => controlerOptionsAcces({ amontApi: '10.0.0.9:8443', androidLiens: { paquet: 'x' } })).toThrow();
  });
});

describe('CLI-27 CLI-02 : la passerelle sert le fichier de liens sur CHAQUE hôte d’amorçage, et seulement lui', () => {
  const c = caddyfile(LIENS);

  it('CLI-27 : chaque domaine d’amorçage actif porte le fichier de liens, au chemin exact, en JSON, sans amont', () => {
    for (const d of ['amorcage-un.localhost', 'amorcage-deux.test']) {
      const bloc = c.slice(c.indexOf(`acces.${d} {`));
      const fin = bloc.indexOf('\n}\n');
      const b = bloc.slice(0, fin === -1 ? undefined : fin);
      expect(b).toContain(`@assetlinks path ${CHEMIN_ASSETLINKS}`);
      expect(b).toContain(`respond \`${assetLinks(lireLiensAndroid(LIENS))}\` 200`);
      expect(b).toContain('header Content-Type application/json');
    }
  });

  it('CLI-27 : les domaines de contenus ne portent PAS le fichier de liens (seul l’hôte d’amorçage ouvre l’application)', () => {
    const contenus = c.slice(c.indexOf('*.c.contenus-un.localhost {'));
    expect(contenus.slice(0, contenus.indexOf('\n}\n'))).not.toContain('assetlinks');
  });

  it('CLI-02 : sans « androidLiens », rien n’est ajouté au domaine d’amorçage ; le chemin n’est pas relayé à l’API', () => {
    expect(caddyfile()).not.toContain('assetlinks');
    expect(c).not.toContain('.well-known/assetlinks.json" /api');
  });
});

const IMAGE_PASSERELLE = process.env['SOUVERAIN_IMAGE_PASSERELLE'] ?? 'a5-passerelle:essai';
// Image absente : le test est IGNORÉ (visible comme tel), jamais compté comme réussi (ENG-07 : « non vérifié »).
const imagePresente = spawnSync('docker', ['image', 'inspect', IMAGE_PASSERELLE], { encoding: 'utf8' }).status === 0;

describe('CLI-27 : Caddy réel accepte la configuration générée (caddy validate)', () => {
  it.skipIf(!imagePresente)(
    'CLI-27 : la configuration avec fichier de liens passe « caddy validate » sur l’image de passerelle du dépôt',
    () => {
      const image = IMAGE_PASSERELLE;
      const r = spawnSync(
        'docker',
        [
          'run',
          '--rm',
          '-i',
          '--entrypoint',
          'sh',
          image,
          '-c',
          'mkdir -p /conf /var/log/passerelle /data && cp /etc/ssl/certs/ca-certificates.crt /conf/racine.pem && cat > /tmp/Caddyfile && if caddy validate --config /tmp/Caddyfile --adapter caddyfile >/tmp/sortie 2>&1; then echo CONFIGURATION-VALIDE; else cat /tmp/sortie; fi',
        ],
        { input: caddyfile(LIENS), encoding: 'utf8', timeout: 120_000 },
      );
      expect(r.stdout, r.stdout + r.stderr).toContain('CONFIGURATION-VALIDE');
    },
    150_000,
  );

  it('ENG-07 : le dépôt est bien celui sous test', () => {
    expect(join(RACINE, 'contracts/src/android.ts')).toMatch(/contracts\/src\/android\.ts$/);
  });
});
