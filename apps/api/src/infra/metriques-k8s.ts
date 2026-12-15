import { request } from 'node:https';
import type { PodMetrique, PorteMetriques } from '../domaine/consommation.js';
import type { AccesApi } from './espaces-k8s.js';

/**
 * ADM-09 : métriques de pods de la grappe (API metrics.k8s.io, servie par metrics-server). Lecture seule, un seul
 * chemin construit ici : l'espace de noms est validé avant d'entrer dans l'URL.
 */
const ESPACE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const UNITES: Readonly<Record<string, number>> = {
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  '': 1,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
};

/** Quantité Kubernetes (« 1234n », « 5632Ki », « 12m ») en nombre d'unités de base (cœurs, octets). */
export function quantite(texte: string): number {
  const m = /^(\d+(?:\.\d+)?)(n|u|m|k|K|M|G|T|Ki|Mi|Gi|Ti)?$/.exec(texte);
  const facteur = UNITES[m?.[2] ?? ''];
  if (m === null || facteur === undefined) throw new Error(`quantité Kubernetes illisible : « ${texte} »`);
  return Number(m[1]) * facteur;
}

interface ListeMetriques {
  items: {
    metadata: { name: string };
    timestamp: string;
    window: string;
    containers: { usage: { cpu: string; memory: string } }[];
  }[];
}

/** « 15s », « 1m0s » → secondes. */
export function fenetreSecondes(f: string): number {
  const m = /^(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(f);
  if (m === null || f === '') throw new Error(`fenêtre de métriques illisible : « ${f} »`);
  return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0);
}

export function metriquesKubernetes(a: AccesApi): PorteMetriques {
  return {
    async podsDeLEspace(espace: string): Promise<PodMetrique[]> {
      if (!ESPACE.test(espace)) throw new Error('espace de noms invalide');
      const corps = await new Promise<string>((ok, ko) => {
        const u = new URL(`/apis/metrics.k8s.io/v1beta1/namespaces/${encodeURIComponent(espace)}/pods`, a.serveur);
        const req = request(
          {
            method: 'GET',
            hostname: u.hostname,
            port: u.port,
            path: u.pathname,
            ca: a.ca,
            ...(a.cert !== undefined && a.cle !== undefined ? { cert: a.cert, key: a.cle } : {}),
            headers: a.jeton !== undefined ? { authorization: `Bearer ${a.jeton()}` } : {},
            timeout: 15_000,
          },
          (rep) => {
            let t = '';
            rep.on('data', (m: Buffer) => (t += m.toString()));
            rep.on('end', () => {
              if (rep.statusCode === 200) ok(t);
              else ko(new Error(`API metrics.k8s.io (${String(rep.statusCode)}) ${t.slice(0, 300)}`));
            });
          },
        );
        req.on('timeout', () => req.destroy(new Error('API metrics.k8s.io : délai dépassé')));
        req.on('error', ko);
        req.end();
      });
      const liste = JSON.parse(corps) as ListeMetriques;
      return liste.items.map((p) => ({
        nom: p.metadata.name,
        horodatage: new Date(p.timestamp),
        fenetreS: fenetreSecondes(p.window),
        memoireOctets: p.containers.reduce((s, c) => s + quantite(c.usage.memory), 0),
        processeurCoeurs: p.containers.reduce((s, c) => s + quantite(c.usage.cpu), 0),
      }));
    },
  };
}
