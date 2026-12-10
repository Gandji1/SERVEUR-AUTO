/**
 * T2-04 — PKI-10 : une région isolée renouvelle ses certificats. Autorité réelle (step-ca figé par versions.lock,
 * ADR-11) portant l'intermédiaire CONTRAINT de la région ; client ACME réel (`step ca certificate`) ; validation
 * http-01 sur un réseau Docker `--internal` : aucune route vers l'extérieur, donc ni DNS ni autorité de la région mère.
 * Le renouvellement est jugé par OpenSSL contre la racine contrainte. Clés éphémères, supprimées en fin d'essai.
 * Image prise sur le miroir (Docker Hub saturé), par l'empreinte figée.
 *
 * NON VÉRIFIÉ : validation `dns-01` par zone `_acme-challenge` déléguée (voie non retenue ici : E-18 §3 la réserve
 * aux noms génériques) ; passerelle Caddy comme client ACME (T2-05) ; deux régions simultanées avec resynchronisation.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  controlerConfigurationRegionale,
  lireContrainte,
  planRenouvellementGeneration,
} from '../../apps/api/src/domaine/pki.js';
import { ouvrirAtelier, RACINE_DEPOT, type Atelier } from './pki-outils.js';

const versions = readFileSync(join(RACINE_DEPOT, 'versions.lock'), 'utf8');
const EMPREINTE = /\[step-ca\][^[]*?empreinte = (sha256:[0-9a-f]{64})/s.exec(versions)?.[1] ?? '';
const IMAGE = `mirror.gcr.io/smallstep/step-ca@${EMPREINTE}`;
const suffixe = randomBytes(4).toString('hex');
const RESEAU = `pki-t204-${suffixe}`;
const CA = `pki-t204-ca-${suffixe}`;
const HOTE_CA = 'ca.region-b.bni';
let a: Atelier;
let dossier: string;

const docker = (args: string[]): { status: number | null; sortie: string } => {
  const r = spawnSync('docker', args, { encoding: 'utf8' });
  return { status: r.status, sortie: `${r.stdout}${r.stderr}` };
};

/** Client ACME dans la région : un conteneur éphémère dont l'alias réseau est le nom à certifier. */
function demander(nom: string, sortie: string, alias = nom): { status: number | null; sortie: string } {
  return docker([
    'run',
    '--rm',
    '--network',
    RESEAU,
    '--network-alias',
    alias,
    '--user',
    'root',
    '--entrypoint',
    'step',
    '-v',
    `${dossier}:/s`,
    IMAGE,
    'ca',
    'certificate',
    nom,
    `/s/${sortie}.crt`,
    `/s/${sortie}.key`,
    '--provisioner',
    'acme',
    '--ca-url',
    `https://${HOTE_CA}:9000`,
    '--root',
    '/s/racine/cert.pem',
    '--force',
  ]);
}

const certificat = (f: string): X509Certificate => new X509Certificate(readFileSync(join(dossier, f)));
const verifier = (f: string): string => {
  const r = spawnSync(
    'openssl',
    ['verify', '-CAfile', join(dossier, 'racine/cert.pem'), '-untrusted', join(dossier, f), join(dossier, f)],
    {
      encoding: 'utf8',
    },
  );
  return r.stdout;
};

beforeAll(() => {
  expect(EMPREINTE).toMatch(/^sha256:/);
  a = ouvrirAtelier();
  dossier = a.dossier;
  a.lancer('racine', ['racine']);
  a.lancer('intermediaire', ['racine', 'inter-region-b']);
  writeFileSync(join(dossier, 'passe'), randomBytes(18).toString('base64url'));
  spawnSync('openssl', [
    'pkcs8',
    '-topk8',
    '-v2',
    'aes-256-cbc',
    '-in',
    join(dossier, 'inter-region-b/cle.pem'),
    '-out',
    join(dossier, 'cle-chiffree.pem'),
    '-passout',
    `file:${join(dossier, 'passe')}`,
  ]);
  const config = {
    root: '/s/racine/cert.pem',
    crt: '/s/inter-region-b/cert.pem',
    key: '/s/cle-chiffree.pem',
    address: ':9000',
    dnsNames: [HOTE_CA],
    logger: { format: 'text' },
    db: { type: 'badgerv2', dataSource: '/tmp/db' },
    authority: {
      provisioners: [
        {
          type: 'ACME',
          name: 'acme',
          challenges: ['http-01', 'tls-alpn-01'],
          // TDR §15.1 : sites de 30 à 90 jours, 30 par défaut.
          claims: { minTLSCertDuration: '5m', maxTLSCertDuration: '2160h', defaultTLSCertDuration: '720h' },
        },
      ],
    },
    tls: { minVersion: 1.2, maxVersion: 1.3, renegotiation: false },
  };
  writeFileSync(join(dossier, 'ca.json'), JSON.stringify(config));
  expect(controlerConfigurationRegionale(config, [HOTE_CA])).toEqual([]);
  expect(docker(['network', 'create', '--internal', RESEAU]).status).toBe(0);
  const r = docker([
    'run',
    '-d',
    '--name',
    CA,
    '--network',
    RESEAU,
    '--network-alias',
    HOTE_CA,
    '--user',
    'root',
    '--entrypoint',
    'step-ca',
    '-v',
    `${dossier}:/s`,
    IMAGE,
    '/s/ca.json',
    '--password-file',
    '/s/passe',
  ]);
  expect(r.status, r.sortie).toBe(0);
  // Attente de l'écoute de l'autorité (réelle, pas une pause fixe).
  for (let i = 0; i < 40; i++) {
    if (docker(['logs', CA]).sortie.includes('Serving HTTPS')) return;
    spawnSync('sleep', ['0.5']);
  }
  throw new Error(`step-ca n'écoute pas : ${docker(['logs', CA]).sortie}`);
}, 120_000);

afterAll(() => {
  docker(['rm', '-f', CA]);
  docker(['network', 'rm', RESEAU]);
  a.nettoyer();
  rmSync(dossier, { recursive: true, force: true });
});

describe('PKI-10 — région isolée : obtention puis renouvellement sans la région mère', () => {
  it('PKI-10 : le réseau de la région n’a aucune route vers l’extérieur (la preuve d’isolement elle-même)', () => {
    const sonde = (cmd: string): { status: number | null; sortie: string } =>
      docker(['run', '--rm', '--network', RESEAU, '--entrypoint', 'sh', IMAGE, '-c', cmd]);
    expect(sonde('wget -q -T 3 -O /dev/null http://1.1.1.1/').status).not.toBe(0);
    expect(sonde('wget -q -T 3 -O /dev/null http://ca.region-mere.bni/').status).not.toBe(0);
    // Témoin : l'autorité de la région, elle, est joignable depuis le même réseau.
    expect(sonde(`wget -q -T 5 --no-check-certificate -O - https://${HOTE_CA}:9000/health`).sortie).toContain('ok');
  }, 60_000);

  it('PKI-10 : obtention par ACME http-01 — certificat de 30 jours, chaîne vérifiée par OpenSSL contre la racine contrainte', () => {
    const r = demander('boutique.bni', 'b1');
    expect(r.status, r.sortie).toBe(0);
    const c = certificat('b1.crt');
    expect(c.subjectAltName).toBe('DNS:boutique.bni');
    const jours = (new Date(c.validTo).getTime() - new Date(c.validFrom).getTime()) / 86_400_000;
    expect(jours).toBeGreaterThan(29.9);
    expect(jours).toBeLessThan(30.1);
    expect(verifier('b1.crt')).toMatch(/: OK/);
    // L'intermédiaire de la région porte bien la contrainte voulue (PKI-01).
    expect(lireContrainte(new X509Certificate(readFileSync(join(dossier, 'inter-region-b/cert.pem'))))?.critique).toBe(
      true,
    );
  }, 90_000);

  it('PKI-10 + D38 : au changement de génération du nom, le certificat est renouvelé — nouvelle clé, nouveau numéro de série, toujours sans la région mère', () => {
    const avant = certificat('b1.crt');
    const emis = [{ numeroSerie: avant.serialNumber, nom: 'boutique.bni', generation: 1 }];
    expect(planRenouvellementGeneration(emis, new Map([['boutique.bni', 1]])).aRenouveler).toEqual([]);
    const plan = planRenouvellementGeneration(emis, new Map([['boutique.bni', 2]]));
    expect(plan.aRenouveler).toEqual([avant.serialNumber]);
    for (const nom of plan.noms) {
      const r = demander(nom, 'b2');
      expect(r.status, r.sortie).toBe(0);
    }
    const apres = certificat('b2.crt');
    expect(apres.serialNumber).not.toBe(avant.serialNumber);
    expect(apres.publicKey.export({ type: 'spki', format: 'pem' })).not.toBe(
      avant.publicKey.export({ type: 'spki', format: 'pem' }),
    );
    expect(verifier('b2.crt')).toMatch(/: OK/);
    // Une fois remplacé, plus rien à renouveler pour cette génération.
    expect(
      planRenouvellementGeneration(
        [{ numeroSerie: apres.serialNumber, nom: 'boutique.bni', generation: 2 }],
        new Map([['boutique.bni', 2]]),
      ).aRenouveler,
    ).toEqual([]);
  }, 90_000);

  it('PKI-10 : un nom qui ne se résout pas dans la région ne reçoit aucun certificat (validation locale, pas de repli sur l’extérieur)', () => {
    const r = demander('google.com', 'b3', 'autre.bni');
    expect(r.status).not.toBe(0);
    expect(() => readFileSync(join(dossier, 'b3.crt'))).toThrow();
  }, 90_000);

  it('PKI-01 + PKI-10 : l’autorité régionale elle-même refuse d’émettre un nom hors de sa contrainte, même validé localement', () => {
    const r = demander('banque.example', 'b4');
    expect(r.status).not.toBe(0);
    expect(() => readFileSync(join(dossier, 'b4.crt'))).toThrow();
    // Cause consignée par l'autorité (et non une panne quelconque) : violation de la contrainte de noms.
    expect(docker(['logs', CA]).sortie).toContain('DNS name \\"banque.example\\" is not permitted by any constraint');
  }, 90_000);
});
