/** Outils des essais de sites statiques (T2-13) : EICAR et double de clamd (protocole INSTREAM réel). */
import { request as httpsRequest } from 'node:https';
import { createServer, type AddressInfo, type Server } from 'node:net';

// EICAR coupée en deux : le dépôt ne contient pas la chaîne entière, qu'un antivirus de poste signalerait.
export const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR' + '-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

/** Double de clamd : même protocole INSTREAM que ClamAV (zINSTREAM, morceaux préfixés par leur longueur, fin à 0). */
export function clamdDouble(): Promise<{ port: number; arreter: () => Promise<void>; connexions: () => number }> {
  let n = 0;
  const serveur: Server = createServer((s) => {
    n++;
    let tampon = Buffer.alloc(0);
    s.on('error', () => undefined);
    s.on('data', (d: Buffer) => {
      tampon = Buffer.concat([tampon, d]);
      const debut = tampon.indexOf(0) + 1; // après « zINSTREAM\0 »
      if (debut === 0) return;
      let p = debut;
      let flux = Buffer.alloc(0);
      for (;;) {
        if (tampon.length < p + 4) return;
        const l = tampon.readUInt32BE(p);
        if (l === 0) break;
        if (tampon.length < p + 4 + l) return;
        flux = Buffer.concat([flux, tampon.subarray(p + 4, p + 4 + l)]);
        p += 4 + l;
      }
      s.end(flux.toString('latin1').includes(EICAR) ? 'stream: Eicar-Test-Signature FOUND\0' : 'stream: OK\0');
    });
  });
  return new Promise((ok) => {
    serveur.listen(0, '127.0.0.1', () => {
      ok({
        port: (serveur.address() as AddressInfo).port,
        connexions: () => n,
        arreter: () =>
          new Promise<void>((fin) => {
            serveur.close(() => {
              fin();
            });
          }),
      });
    });
  });
}

/** Client HTTPS du banc (IP, SNI, chaîne vérifiée) qui rend aussi les en-têtes ; la réponse reçue prime sur une coupure. */
export function requeteComplete(
  ip: string,
  nom: string,
  racine: string,
  o: { methode?: string; chemin?: string; corps?: string; typeCorps?: string },
): Promise<{ statut: number; corps: string; entetes: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    let vu: { statut: number; corps: string; entetes: Record<string, string | string[] | undefined> } | null = null;
    const r = httpsRequest(
      {
        host: ip,
        port: 443,
        servername: nom,
        path: o.chemin ?? '/',
        method: o.methode ?? 'GET',
        headers: {
          host: nom,
          'user-agent': 'banc-essai/1.0',
          ...(o.corps ? { 'content-type': o.typeCorps ?? 'application/json' } : {}),
        },
        ca: racine,
        agent: false,
        timeout: 30_000,
      },
      (res) => {
        vu = { statut: res.statusCode ?? 0, corps: '', entetes: res.headers };
        const m: Buffer[] = [];
        res.on('data', (c: Buffer) => m.push(c));
        res.on('end', () => {
          resolve({ statut: res.statusCode ?? 0, corps: Buffer.concat(m).toString(), entetes: res.headers });
        });
      },
    );
    r.on('error', (e) => {
      if (vu !== null) resolve(vu);
      else reject(e);
    });
    r.on('timeout', () => r.destroy(new Error('délai dépassé')));
    r.end(o.corps);
  });
}
