import { request as http } from 'node:http';
import { request as https } from 'node:https';
import type { RegistreOci } from '../domaine/signature-image.js';

/**
 * Client minimal en lecture de l'API de distribution OCI du registre interne (Zot, ADR-19). Une réponse 404
 * donne « absent » ; toute autre réponse non 200 est une erreur (jamais confondue avec une absence).
 */
export function registreHttp(base: string, ca?: Buffer): RegistreOci {
  const u = new URL(base);
  const lire = (chemin: string, accept: string): Promise<Buffer | undefined> =>
    new Promise((ok, ko) => {
      const req = (u.protocol === 'https:' ? https : http)(
        {
          hostname: u.hostname,
          port: u.port,
          path: chemin,
          method: 'GET',
          headers: { accept },
          timeout: 10_000,
          ...(ca !== undefined ? { ca } : {}),
        },
        (rep) => {
          const morceaux: Buffer[] = [];
          rep.on('data', (m: Buffer) => morceaux.push(m));
          rep.on('end', () => {
            if (rep.statusCode === 404) ok(undefined);
            else if (rep.statusCode === 200) ok(Buffer.concat(morceaux));
            else ko(new Error(`registre : ${chemin} répond ${String(rep.statusCode)}`));
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('registre : délai dépassé')));
      req.on('error', ko);
      req.end();
    });
  return {
    manifeste: (depot, reference) =>
      lire(
        `/v2/${depot}/manifests/${reference}`,
        'application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json',
      ),
    blob: (depot, empreinte) => lire(`/v2/${depot}/blobs/${empreinte}`, 'application/octet-stream'),
  };
}
