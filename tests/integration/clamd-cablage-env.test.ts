/**
 * SEC-13 — le câblage variable d'environnement → AnalyseurClamd : SOUVERAIN_STATIQUE_CLAMD et SOUVERAIN_MEDIAS_CLAMD
 * désignent un DOUBLE TCP de clamd ; l'analyseur effectivement câblé dans la configuration produite par
 * `statiqueDeLEnvironnement` et `mediasDeLEnvironnement` doit rendre « infecte » (FOUND), « indisponible » (silence,
 * réponse inattendue) et n'être « sain » que sur « stream: OK ». Un analyseur toujours « sain » (ou ignorant la
 * variable) ferait échouer ces tests : la présence de l'analyseur (toBeDefined) ne suffit pas.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { analyserOuRefuser, type AnalyseurAntivirus } from '../../apps/api/src/domaine/antivirus.js';
import { mediasDeLEnvironnement } from '../../apps/api/src/infra/medias-env.js';
import { statiqueDeLEnvironnement } from '../../apps/api/src/infra/statique-env.js';

const dossier = mkdtempSync(join(tmpdir(), 'clamd-cablage-'));
afterAll(() => {
  rmSync(dossier, { recursive: true, force: true });
});

const cle = (): { id: string; secret: string } => ({
  id: `GK${randomBytes(12).toString('hex')}`,
  secret: randomBytes(32).toString('hex'),
});
const fichierCleStatique = join(dossier, 'cle.json');
writeFileSync(fichierCleStatique, JSON.stringify(cle()));
const fichierClesMedias = join(dossier, 'cles.json');
writeFileSync(fichierClesMedias, JSON.stringify({ 'app-a': { servi: cle(), quarantaine: cle() } }));

const envStatique = (clamd: string): Record<string, string> => ({
  SOUVERAIN_STATIQUE_S3: 'http://127.0.0.1:1',
  SOUVERAIN_STATIQUE_REGION: 'souverain',
  SOUVERAIN_STATIQUE_QUARANTAINE: 'quarantaine-sites',
  SOUVERAIN_STATIQUE_CLE_QUARANTAINE: fichierCleStatique,
  SOUVERAIN_STATIQUE_CLAMD: clamd,
  SOUVERAIN_STATIQUE_GARAGE_COMMANDE: JSON.stringify([
    '/usr/bin/garage',
    '-c',
    '/etc/garage.toml',
    '-h',
    'id@garage:3901',
  ]),
  SOUVERAIN_STATIQUE_AMONT_WEB: '10.43.0.7:3902',
  SOUVERAIN_STATIQUE_DOMAINE_WEB: '.web.souverain.internal',
});
const envMedias = (clamd: string): Record<string, string> => ({
  SOUVERAIN_MEDIAS_S3: 'http://127.0.0.1:1',
  SOUVERAIN_MEDIAS_REGION: 'souverain',
  SOUVERAIN_MEDIAS_CLES: fichierClesMedias,
  SOUVERAIN_MEDIAS_CLAMD: clamd,
  SOUVERAIN_MEDIAS_PLAFOND_APPLICATION: '100000',
  SOUVERAIN_MEDIAS_PLAFOND_LOCATAIRE: '200000',
  SOUVERAIN_MEDIAS_FICHIER_MAX: '50000',
});

/** Les deux câblages, vus comme « l'analyseur que le moteur utilisera ». */
const cablages: [string, (clamd: string) => AnalyseurAntivirus | undefined][] = [
  ['SOUVERAIN_STATIQUE_CLAMD', (clamd) => statiqueDeLEnvironnement(envStatique(clamd))?.statique.analyseur],
  ['SOUVERAIN_MEDIAS_CLAMD', (clamd) => mediasDeLEnvironnement(envMedias(clamd), {} as unknown as pg.Pool)?.analyseur],
];

const serveurs: Server[] = [];
const sockets: Socket[] = [];
afterEach(() => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of serveurs.splice(0)) s.close();
});

/** Double de clamd : à la fin du flux INSTREAM (quatre octets nuls), appelle `quandFlux` ; le silence = ne rien faire. */
async function double(quandFlux: (s: Socket) => void): Promise<string> {
  const srv = createServer((s) => {
    sockets.push(s);
    s.on('error', () => undefined);
    let tampon = Buffer.alloc(0);
    let fini = false;
    s.on('data', (b: Buffer) => {
      tampon = Buffer.concat([tampon, b]);
      if (!fini && tampon.length >= 15 && tampon.subarray(tampon.length - 4).equals(Buffer.alloc(4))) {
        fini = true;
        quandFlux(s);
      }
    });
  });
  serveurs.push(srv);
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  const adr = srv.address();
  if (adr === null || typeof adr === 'string') throw new Error('port');
  return `127.0.0.1:${String(adr.port)}`;
}

const octets = new TextEncoder().encode('contenu quelconque');

describe.each(cablages)('SEC-13 — %s pilote l’analyseur effectivement câblé', (_variable, cabler) => {
  it('SEC-13 : le double répond « FOUND » → infecte avec la signature (jamais sain)', async () => {
    const analyseur = cabler(await double((s) => s.end('stream: Eicar-Signature FOUND\0')));
    expect(analyseur).toBeDefined();
    expect(await analyseur?.analyser(octets)).toEqual({ etat: 'infecte', signature: 'Eicar-Signature' });
    expect(await analyserOuRefuser(analyseur, octets)).toEqual({ etat: 'infecte', signature: 'Eicar-Signature' });
  });

  it('SEC-13 : « stream: OK » → sain (le câblage atteint bien le double désigné)', async () => {
    const analyseur = cabler(await double((s) => s.end('stream: OK\0')));
    expect(await analyseur?.analyser(octets)).toEqual({ etat: 'sain' });
  });

  it('SEC-13 : réponse inattendue du double → indisponible, jamais sain', async () => {
    const analyseur = cabler(await double((s) => s.end('ERROR\0')));
    expect(await analyseur?.analyser(octets)).toEqual({ etat: 'indisponible', raison: 'réponse de clamd : ERROR' });
  });

  it('SEC-13 : rien n’écoute à l’adresse désignée → indisponible « injoignable »', async () => {
    const analyseur = cabler('127.0.0.1:1');
    expect(await analyseur?.analyser(octets)).toMatchObject({ etat: 'indisponible' });
  });
});

describe('SEC-13 — silence de clamd derrière chaque câblage', () => {
  // Le délai par défaut de l'adaptateur (30 s) est celui qui s'applique au câblage : les deux se mesurent en parallèle.
  it('SEC-13 : le double se tait → indisponible, jamais sain (refus par défaut, les deux câblages)', async () => {
    const verdicts = await Promise.all(
      cablages.map(async ([variable, cabler]) => {
        const analyseur = cabler(await double(() => undefined));
        return [variable, (await analyserOuRefuser(analyseur, octets)).etat] as const;
      }),
    );
    expect(verdicts).toEqual(cablages.map(([variable]) => [variable, 'indisponible']));
  }, 45_000);
});
