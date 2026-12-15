import type { PorteSites } from '../domaine/site-statique.js';
import { compartimentDeSite } from '../domaine/site-statique.js';
import type { CleS3 } from '../domaine/urls-presignees.js';
import { DepotGarage } from './depot-garage.js';

/**
 * PorteSites sur Garage (ADR-07, ADR-20) : un compartiment par site, une clé S3 PROPRE à ce compartiment, le mode
 * « site web » activé. Les opérations d'administration (compartiments, clés, quotas) passent par la ligne de commande
 * de Garage dans une instance (`admin`) : l'API d'administration n'écoute que sur la boucle locale du pod (E-17 §1).
 * Les objets passent par l'API S3 en URL présignées de courte durée, comme tout client (DAT-10).
 *
 * NON VÉRIFIÉ : l'exécution de `admin` par le plan de contrôle en production (le banc l'exécute par kubectl exec).
 */
export interface AccesSites {
  readonly s3: string;
  readonly region: string;
  /** Lance « /garage <arguments> » dans une instance Garage et rend sa sortie. */
  readonly admin: (arguments_: readonly string[]) => Promise<string>;
  /** Adresse IP littérale et port du service web de Garage (E-14). */
  readonly amontWeb: () => Promise<string>;
  /** Suffixe de nom d'hôte du service web (« .web.souverain.internal »). */
  readonly domaineWeb: string;
}

const dormir = (ms: number): Promise<void> =>
  new Promise((ok) => {
    setTimeout(ok, ms);
  });

export function sitesGarage(a: AccesSites): PorteSites & { depotDe(site: string): Promise<DepotGarage> } {
  const cles = new Map<string, CleS3>();
  const nomCle = (site: string): string => `cle-${compartimentDeSite(site)}`;
  const cleDe = async (site: string): Promise<CleS3> => {
    const connue = cles.get(site);
    if (connue !== undefined) return connue;
    const sortie = await a.admin(['key', 'info', nomCle(site), '--show-secret']);
    const id = /GK[0-9a-f]+/.exec(sortie)?.[0];
    const secret = /Secret key:\s+([0-9a-f]{64})/.exec(sortie)?.[1];
    if (id === undefined || secret === undefined) throw new Error('clé du site illisible');
    const c = { id, secret };
    cles.set(site, c);
    return c;
  };
  const depotDe = async (site: string): Promise<DepotGarage> =>
    new DepotGarage({
      base: a.s3,
      region: a.region,
      compartiment: compartimentDeSite(site),
      acces: await cleDe(site),
    });
  const existe = async (nom: string, motif: RegExp): Promise<boolean> => motif.test(await a.admin([...nom.split(' ')]));

  return {
    depotDe,
    async preparer(site, limiteOctets) {
      const b = compartimentDeSite(site);
      if (!(await existe('bucket list', new RegExp(`(^|\\s)${b}(\\s|$)`, 'm')))) await a.admin(['bucket', 'create', b]);
      if (!(await existe('key list', new RegExp(`(^|\\s)${nomCle(site)}(\\s|$)`, 'm')))) {
        const sortie = await a.admin(['key', 'create', nomCle(site)]);
        if (!/GK[0-9a-f]+/.test(sortie)) throw new Error('clé du site non créée');
      }
      await a.admin(['bucket', 'allow', '--read', '--write', '--owner', b, '--key', nomCle(site)]);
      await a.admin([
        'bucket',
        'website',
        '--allow',
        '--index-document',
        'index.html',
        '--error-document',
        '404.html',
        b,
      ]);
      await a.admin(['bucket', 'set-quotas', b, '--max-size', `${String(Math.ceil(limiteOctets / 1_048_576))}MiB`]);
      // Les droits se propagent entre instances : trois lectures de suite réussies avant de rendre la main.
      const depot = await depotDe(site);
      let suite = 0;
      for (let i = 0; i < 60 && suite < 3; i++) {
        suite = (await depot.appeler('HEAD', '')).status === 200 ? suite + 1 : 0;
        if (suite < 3) await dormir(500);
      }
      if (suite < 3) throw new Error('droits du site non propagés');
    },
    async deposer(site, chemin, octets, type) {
      // Copie exacte : un Buffer issu d'une archive est une vue sur toute l'archive (son `.buffer` serait l'archive entière).
      await (await depotDe(site)).deposer(chemin, new Uint8Array(octets), type);
    },
    async lire(site, chemin) {
      return (await depotDe(site)).lire(chemin);
    },
    async retirer(site, chemin) {
      await (await depotDe(site)).supprimer(chemin);
    },
    async lister(site) {
      const depot = await depotDe(site);
      const sortie: { chemin: string; taille: number }[] = [];
      let jeton: string | undefined;
      do {
        const r = await depot.appeler('GET', '', {
          parametres: { 'list-type': '2', ...(jeton !== undefined ? { 'continuation-token': jeton } : {}) },
        });
        if (!r.ok) throw new Error(`Garage ListObjectsV2 : ${String(r.status)}`);
        const xml = await r.text();
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const cle = /<Key>([^<]*)<\/Key>/.exec(m[1] ?? '')?.[1];
          const taille = /<Size>(\d+)<\/Size>/.exec(m[1] ?? '')?.[1];
          if (cle !== undefined && taille !== undefined)
            sortie.push({ chemin: cle.replaceAll('&amp;', '&'), taille: Number(taille) });
        }
        jeton = /<IsTruncated>true<\/IsTruncated>/.test(xml)
          ? /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1]
          : undefined;
      } while (jeton !== undefined);
      return sortie;
    },
    async detruire(site) {
      const b = compartimentDeSite(site);
      if (await existe('bucket list', new RegExp(`(^|\\s)${b}(\\s|$)`, 'm'))) {
        const depot = await depotDe(site);
        for (const o of await this.lister(site)) await depot.supprimer(o.chemin);
        await a.admin(['bucket', 'delete', '--yes', b]);
      }
      if (await existe('key list', new RegExp(`(^|\\s)${nomCle(site)}(\\s|$)`, 'm')))
        await a.admin(['key', 'delete', '--yes', nomCle(site)]);
      cles.delete(site);
    },
    async amont(site) {
      return { amont: await a.amontWeb(), hote: `${compartimentDeSite(site)}${a.domaineWeb}` };
    },
  };
}
