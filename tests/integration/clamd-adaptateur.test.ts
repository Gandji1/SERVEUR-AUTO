/**
 * SEC-13, DAT-11 — adaptateur clamd (infra/clamd.ts) contre un DOUBLE TCP : le comportement FAIL-CLOSED. Seul
 * « stream: OK » net vaut « sain » ; délai dépassé, réponse inattendue (ERROR, vide, dépassement de StreamMaxLength),
 * connexion coupée en cours d'envoi, injoignable → « indisponible », jamais « sain ». Le double parle le protocole
 * INSTREAM (zINSTREAM\0, morceaux précédés de leur longueur sur 4 octets, longueur nulle finale).
 */
import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AnalyseurClamd } from '../../apps/api/src/infra/clamd.js';

type Comportement = (s: Socket, recu: () => Buffer) => void;

const serveurs: Server[] = [];
const sockets: Socket[] = [];
afterEach(() => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of serveurs.splice(0)) s.close();
});

/** Lance un double de clamd ; `quandFlux` est appelé quand le flux est complet (longueur nulle reçue). */
async function double(quandFlux: Comportement, enCours?: Comportement): Promise<number> {
  const srv = createServer((s) => {
    sockets.push(s);
    s.on('error', () => undefined);
    let tampon = Buffer.alloc(0);
    let fini = false;
    s.on('data', (b: Buffer) => {
      tampon = Buffer.concat([tampon, b]);
      if (enCours && tampon.length > 0 && !fini) enCours(s, () => tampon);
      // fin de flux : quatre octets nuls à la fin du tampon, après l'en-tête zINSTREAM\0
      if (!fini && tampon.length >= 15 && tampon.subarray(tampon.length - 4).equals(Buffer.alloc(4))) {
        fini = true;
        quandFlux(s, () => tampon);
      }
    });
  });
  serveurs.push(srv);
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  const adr = srv.address();
  if (adr === null || typeof adr === 'string') throw new Error('port');
  return adr.port;
}

const analyseur = (port: number, delaiMs = 3000): AnalyseurClamd =>
  new AnalyseurClamd({ hote: '127.0.0.1', port, delaiMs });
const octets = new TextEncoder().encode('contenu quelconque');

describe('SEC-13 — clamd : seul « stream: OK » vaut sain (fail-closed)', () => {
  it('SEC-13 : « stream: OK » → sain ; le flux INSTREAM est conforme (en-tête, longueur, octets, longueur nulle)', async () => {
    let vu = Buffer.alloc(0);
    const port = await double((s, recu) => {
      vu = Buffer.from(recu());
      s.end('stream: OK\0');
    });
    expect(await analyseur(port).analyser(octets)).toEqual({ etat: 'sain' });
    expect(vu.subarray(0, 10).toString('latin1')).toBe('zINSTREAM\0');
    expect(vu.readUInt32BE(10)).toBe(octets.length);
    expect(vu.subarray(14, 14 + octets.length).equals(Buffer.from(octets))).toBe(true);
    expect(vu.subarray(14 + octets.length).equals(Buffer.alloc(4))).toBe(true);
  });

  it('SEC-13 : « stream: Eicar-Signature FOUND » → infecte avec la signature', async () => {
    const port = await double((s) => s.end('stream: Eicar-Signature FOUND\0'));
    expect(await analyseur(port).analyser(octets)).toEqual({ etat: 'infecte', signature: 'Eicar-Signature' });
  });

  it('SEC-13 : le silence jusqu’au délai → indisponible « délai de clamd dépassé », jamais sain', async () => {
    const port = await double(() => undefined); // ne répond jamais, garde la connexion ouverte
    const debut = Date.now();
    const r = await analyseur(port, 300).analyser(octets);
    expect(r).toEqual({ etat: 'indisponible', raison: 'délai de clamd dépassé' });
    expect(Date.now() - debut).toBeLessThan(2500);
  });

  it.each([
    ['ERROR', 'ERROR\0', 'réponse de clamd : ERROR'],
    ['réponse vide (connexion fermée sans rien dire)', '', 'réponse de clamd : vide'],
    [
      'dépassement de StreamMaxLength',
      'INSTREAM size limit exceeded. ERROR\0',
      'réponse de clamd : INSTREAM size limit exceeded. ERROR',
    ],
    ['« stream: OK » suivi de bruit', 'stream: OK extra\0', 'réponse de clamd : stream: OK extra'],
    ['« OK » sans préfixe', 'OK\0', 'réponse de clamd : OK'],
    ['« stream: ERROR »', 'stream: ERROR\0', 'réponse de clamd : stream: ERROR'],
  ])('SEC-13 : %s → indisponible, jamais sain', async (_nom, reponse, raison) => {
    const port = await double((s) => s.end(reponse));
    expect(await analyseur(port).analyser(octets)).toEqual({ etat: 'indisponible', raison });
  });

  it('SEC-13 : connexion coupée en cours d’envoi → indisponible, jamais sain', async () => {
    const port = await double(
      () => undefined,
      (s) => s.destroy(), // coupe dès les premiers octets reçus
    );
    const gros = new Uint8Array(3 * 1024 * 1024).fill(0x61);
    const r = await analyseur(port).analyser(gros);
    expect(r.etat).toBe('indisponible');
  });

  it('SEC-13 : une réponse tardive après le délai ne remplace pas le verdict « indisponible »', async () => {
    const port = await double((s) => {
      setTimeout(() => s.write('stream: OK\0'), 600);
    });
    const r = await analyseur(port, 200).analyser(octets);
    expect(r).toEqual({ etat: 'indisponible', raison: 'délai de clamd dépassé' });
  });

  it('SEC-13 : clamd injoignable → indisponible « injoignable »', async () => {
    const r = await new AnalyseurClamd({ hote: '127.0.0.1', port: 1, delaiMs: 2000 }).analyser(octets);
    expect(r).toMatchObject({ etat: 'indisponible', raison: expect.stringContaining('clamd injoignable') as unknown });
  });
});
