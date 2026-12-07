/**
 * T2-08 / DAT-11 — analyse antivirus contre un VRAI clamd (ClamAV, ADR-34 brouillon), avec la chaîne de test
 * EICAR (publique, inoffensive, reconnue par tout antivirus). Le conteneur est lancé par l'essai, sur un port
 * tiré au hasard ; il utilise la base de signatures livrée dans l'image (le miroir interne, OBS-07, n'existe
 * pas encore). Si l'image ne peut pas être récupérée, l'essai est SAUTÉ et le dit : « non vérifié », pas « réussi ».
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deposerMedia, type DepotObjets } from '../../apps/api/src/domaine/depot-medias.js';
import type { Limites } from '../../apps/api/src/domaine/medias.js';
import { AnalyseurClamd } from '../../apps/api/src/infra/clamd.js';

const IMAGE = 'mirror.gcr.io/clamav/clamav@sha256:918b668d446b43590ab99ed418b987b38dd8785a938a8d6e15f6836961458a83';
const NOM = `clamd-essai-${randomBytes(3).toString('hex')}`;
const PORT = 33_000 + Math.floor(Math.random() * 900);
// EICAR est coupée en deux : le dépôt ne contient pas la chaîne entière, qu'un antivirus de poste signalerait.
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR' + '-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
const limites: Limites = {
  fichierOctets: 1 << 20,
  applicationUtiliseOctets: 0,
  applicationOctets: 1 << 30,
  locataireUtiliseOctets: 0,
  locataireOctets: 1 << 30,
};
const octets = (s: string): Uint8Array => new TextEncoder().encode(s);

let pret = false;
const analyseur = new AnalyseurClamd({ hote: '127.0.0.1', port: PORT, delaiMs: 20_000 });
const depotCompteur = (): DepotObjets & { n: () => number } => {
  const m = new Map<string, Uint8Array>();
  return {
    n: () => m.size,
    deposer: (c, o) => {
      m.set(c, o);
      return Promise.resolve();
    },
    lire: (c) => Promise.resolve(m.get(c) ?? null),
  };
};

beforeAll(async () => {
  try {
    execFileSync('docker', ['pull', '-q', IMAGE], { stdio: 'ignore', timeout: 300_000 });
    execFileSync(
      'docker',
      ['run', '-d', '--name', NOM, '-p', `127.0.0.1:${String(PORT)}:3310`, '-e', 'CLAMAV_NO_FRESHCLAMD=true', IMAGE],
      { stdio: 'ignore' },
    );
  } catch {
    return; // image indisponible : les essais se sautent
  }
  for (let i = 0; i < 90 && !pret; i++) {
    const r = await analyseur.analyser(octets('bonjour'));
    if (r.etat === 'sain') pret = true;
    else await new Promise((res) => setTimeout(res, 2000));
  }
  // Un clamd qui ne répond pas est un échec, jamais un essai passé sous silence.
  if (!pret) throw new Error('clamd indisponible : l’analyse antivirus réelle n’a pas pu être éprouvée');
}, 400_000);

afterAll(() => {
  try {
    execFileSync('docker', ['rm', '-f', NOM], { stdio: 'ignore' });
  } catch {
    /* déjà absent */
  }
});

describe('DAT-11 — clamd réel (EICAR)', () => {
  it('DAT-11 : EICAR est refusée et n’atteint pas le dépôt ; un fichier sain passe', async () => {
    const direct = await analyseur.analyser(octets(EICAR));
    expect(direct.etat).toBe('infecte');
    expect(direct).toMatchObject({ signature: expect.stringContaining('Eicar') as unknown });

    const depot = depotCompteur();
    const r = await deposerMedia({
      depot,
      analyseur,
      cle: 'a/eicar.txt',
      octets: octets(EICAR),
      typeDeclare: 'text/plain',
      limites,
    });
    expect(r).toMatchObject({ refus: { code: 'VIRUS' } });
    expect(depot.n()).toBe(0);

    const ok = await deposerMedia({
      depot,
      analyseur,
      cle: 'a/ok.txt',
      octets: octets('bonjour'),
      typeDeclare: 'text/plain',
      limites,
    });
    expect(ok).toEqual({ type: 'text/plain', chiffre: false });
    expect(depot.n()).toBe(1);
  }, 120_000);

  it('DAT-11 : un fichier de plusieurs morceaux INSTREAM (> 64 Kio) est accepté et analysé en entier', async () => {
    // Limite connue : la signature EICAR n'est reconnue qu'en tête de fichier (propriété de ClamAV) ; ce cas
    // prouve donc le découpage en morceaux (réponse nette), la détection étant prouvée plus haut.
    expect((await analyseur.analyser(octets('a'.repeat(200_000)))).etat).toBe('sain');
  }, 120_000);

  it('DAT-11 : clamd injoignable — refus par défaut, rien n’est écrit (ne dépend pas de l’image)', async () => {
    const mort = new AnalyseurClamd({ hote: '127.0.0.1', port: 1, delaiMs: 2000 });
    const depot = depotCompteur();
    const r = await deposerMedia({
      depot,
      analyseur: mort,
      cle: 'a/x.txt',
      octets: octets('bonjour'),
      typeDeclare: 'text/plain',
      limites,
    });
    expect(r).toMatchObject({ refus: { code: 'ANALYSE_INDISPONIBLE' } });
    expect(depot.n()).toBe(0);
  });
});
