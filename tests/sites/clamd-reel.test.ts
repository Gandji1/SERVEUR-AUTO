/**
 * T2-13 — SEC-13, EXP-04 : l'adaptateur clamd (infra/clamd.ts) et analyserSite face à un clamd RÉEL (ClamAV, image
 * `SOUVERAIN_IMAGE_CLAMAV`, par défaut le miroir mirror.gcr.io/clamav/clamav:1.4, signatures de l'image : aucune mise à
 * jour de signatures n'est faite, donc rien à joindre hors du banc). Docker est requis, comme pour les autres bancs.
 *
 * Non vérifié ici : la fraîcheur des signatures (freshclam coupé) et clamd en grappe (tests/grappe/sites-statiques).
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnalyseurClamd } from '../../apps/api/src/infra/clamd.js';
import { analyserSite, type FichierSite } from '../../apps/api/src/domaine/site-statique.js';
import { attendre, docker } from '../securite/passerelles-banc-outils.js';
import { EICAR } from './outils-site.js';

const IMAGE = process.env['SOUVERAIN_IMAGE_CLAMAV'] ?? 'mirror.gcr.io/clamav/clamav:1.4';
const NOM = `c4-clamd-${randomBytes(4).toString('hex')}`;
let port = 0;

const fichier = (chemin: string, contenu: string): FichierSite => ({
  chemin,
  octets: Buffer.from(contenu),
  type: 'text/plain',
});

beforeAll(async () => {
  const r = docker(['run', '-d', '--name', NOM, '-p', '127.0.0.1::3310', '-e', 'CLAMAV_NO_FRESHCLAMD=true', IMAGE]);
  if (r.status !== 0) throw new Error(`clamd réel : docker run impossible : ${r.sortie.slice(-500)}`);
  const m = /:(\d+)\s*$/m.exec(docker(['port', NOM, '3310/tcp']).sortie);
  port = Number(m?.[1] ?? 0);
  expect(port).toBeGreaterThan(0);
  const sonde = new AnalyseurClamd({ hote: '127.0.0.1', port, delaiMs: 3000 });
  // Le chargement des signatures prend de longues secondes : on attend une réponse « sain » (jamais « indisponible »).
  await attendre(async () => (await sonde.analyser(Buffer.from('sonde'))).etat === 'sain', 240_000, 'clamd prêt');
}, 300_000);

afterAll(() => {
  docker(['rm', '-f', NOM]);
});

describe('T2-13 — SEC-13, EXP-04 : clamd RÉEL (ClamAV)', () => {
  const a = (): AnalyseurClamd => new AnalyseurClamd({ hote: '127.0.0.1', port, delaiMs: 20_000 });

  it('SEC-13 : un site sain passe l’analyse (archive et fichiers)', async () => {
    expect(await analyserSite(a(), Buffer.from('zip'), [fichier('index.html', '<p>bonjour</p>')])).toBeNull();
  });

  it('SEC-13, EXP-04 : EICAR dans un fichier du site → VIRUS, chemin rendu, signature de ClamAV', async () => {
    const r = await analyserSite(a(), Buffer.from('zip'), [
      fichier('index.html', '<p>ok</p>'),
      fichier('piege.txt', EICAR),
    ]);
    expect(r).toMatchObject({ code: 'VIRUS', chemin: 'piege.txt' });
    expect(r && 'signature' in r ? r.signature : '').toMatch(/eicar/i);
  });

  it('SEC-13, EXP-04 : EICAR dans l’archive elle-même → VIRUS sur « (archive) »', async () => {
    expect(await analyserSite(a(), Buffer.from(EICAR), [fichier('index.html', '<p>ok</p>')])).toMatchObject({
      code: 'VIRUS',
      chemin: '(archive)',
    });
  });

  it('SEC-13 : clamd arrêté → ANALYSE_INDISPONIBLE (refus par défaut), jamais « sain »', async () => {
    docker(['stop', '-t', '2', NOM]);
    expect(await analyserSite(a(), Buffer.from('zip'), [fichier('index.html', '<p>ok</p>')])).toMatchObject({
      code: 'ANALYSE_INDISPONIBLE',
    });
  });
});
