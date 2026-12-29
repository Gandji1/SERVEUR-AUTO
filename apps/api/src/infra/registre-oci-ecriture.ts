import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { createHash } from 'node:crypto';
import type { RegistreEcriture } from '../domaine/publication-image.js';
import { registreHttp } from './registre-oci.js';

/**
 * Client du registre interne (API de distribution OCI, Zot ADR-19) : lecture de registre-oci.ts, plus dépôt d'un blob
 * et d'un manifeste (signature). L'authentification (identifiant et secret du compte de publication) est lue par
 * l'appelant dans un fichier monté depuis un Secret : jamais en argument ni dans le journal. Le mode d'authentification
 * de Zot par organisation n'est pas fixé (voir docs/exploitation/sites-dynamiques.md) : sans identifiants, aucun en-tête.
 */
export function registreHttpEcriture(
  base: string,
  ca?: Buffer,
  basic?: { utilisateur: string; secret: string },
): RegistreEcriture {
  const u = new URL(base);
  const envoyer = (
    methode: string,
    chemin: string,
    corps: Buffer | undefined,
    entetes: Record<string, string>,
  ): Promise<{ statut: number; entetes: Record<string, string | string[] | undefined>; corps: Buffer }> =>
    new Promise((ok, ko) => {
      const req = (u.protocol === 'https:' ? https : http)(
        {
          hostname: u.hostname,
          port: u.port,
          path: chemin,
          method: methode,
          timeout: 30_000,
          headers: {
            ...entetes,
            ...(basic !== undefined
              ? { authorization: `Basic ${Buffer.from(`${basic.utilisateur}:${basic.secret}`).toString('base64')}` }
              : {}),
          },
          ...(ca !== undefined ? { ca } : {}),
        },
        (rep) => {
          const m: Buffer[] = [];
          rep.on('data', (b: Buffer) => m.push(b));
          rep.on('end', () => {
            ok({ statut: rep.statusCode ?? 0, entetes: rep.headers, corps: Buffer.concat(m) });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('registre : délai dépassé')));
      req.on('error', ko);
      if (corps !== undefined) req.write(corps);
      req.end();
    });
  return {
    ...registreHttp(base, ca),
    async deposerBlob(depot, contenu) {
      const d = `sha256:${createHash('sha256').update(contenu).digest('hex')}`;
      const debut = await envoyer('POST', `/v2/${depot}/blobs/uploads/`, undefined, {});
      const lieu = debut.entetes['location'];
      if (debut.statut !== 202 || typeof lieu !== 'string')
        throw new Error(`registre : ouverture du dépôt de blob (${String(debut.statut)})`);
      const chemin = lieu.startsWith('http') ? new URL(lieu).pathname + new URL(lieu).search : lieu;
      const fin = await envoyer('PUT', `${chemin}${chemin.includes('?') ? '&' : '?'}digest=${d}`, contenu, {
        'content-type': 'application/octet-stream',
        'content-length': String(contenu.length),
      });
      if (fin.statut !== 201) throw new Error(`registre : dépôt de blob (${String(fin.statut)})`);
      return d;
    },
    async deposerManifeste(depot, reference, contenu, type) {
      const r = await envoyer('PUT', `/v2/${depot}/manifests/${reference}`, contenu, { 'content-type': type });
      if (r.statut !== 201) throw new Error(`registre : dépôt du manifeste (${String(r.statut)})`);
    },
  };
}
