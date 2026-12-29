import { request } from 'node:https';
import type { ObjetKube } from '../domaine/deploiement.js';
import type { PorteJobs } from '../domaine/migration-application.js';
import type { AccesApi } from './espaces-k8s.js';

/**
 * PorteJobs par l'API Kubernetes de la région (APP-06, APP-05). Écriture par « server-side apply » (rejouable) ;
 * les chemins sont construits ici (espace et nom validés), jamais fournis tels quels par l'appelant.
 */
const NOM = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

export function jobsKubernetes(a: AccesApi): PorteJobs {
  const appel = (
    methode: string,
    ch: string,
    corps?: unknown,
    type = 'application/json',
  ): Promise<{ statut: number; corps: string }> =>
    new Promise((ok, ko) => {
      const u = new URL(ch, a.serveur);
      const req = request(
        {
          method: methode,
          hostname: u.hostname,
          port: u.port,
          path: u.pathname + u.search,
          ca: a.ca,
          ...(a.cert !== undefined && a.cle !== undefined ? { cert: a.cert, key: a.cle } : {}),
          headers: { 'content-type': type, ...(a.jeton !== undefined ? { authorization: `Bearer ${a.jeton()}` } : {}) },
          timeout: 15_000,
        },
        (rep) => {
          let t = '';
          rep.on('data', (m: Buffer) => (t += m.toString()));
          rep.on('end', () => {
            ok({ statut: rep.statusCode ?? 0, corps: t });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('API Kubernetes : délai dépassé')));
      req.on('error', ko);
      if (corps !== undefined) req.write(JSON.stringify(corps));
      req.end();
    });
  const chemin = (espace: string, nom: string): string => {
    if (!NOM.test(espace) || !NOM.test(nom)) throw new Error('nom de Job invalide');
    return `/apis/batch/v1/namespaces/${espace}/jobs/${nom}`;
  };
  return {
    async lire(espace, nom) {
      const r = await appel('GET', chemin(espace, nom));
      if (r.statut === 404) return undefined;
      if (r.statut !== 200) throw new Error(`API Kubernetes : lecture du Job (${String(r.statut)})`);
      const j = JSON.parse(r.corps) as {
        status?: { conditions?: { type: string; status: string; reason?: string }[] };
      };
      const c = j.status?.conditions ?? [];
      if (c.some((x) => x.type === 'Complete' && x.status === 'True')) return { etat: 'reussi' };
      const ko = c.find((x) => x.type === 'Failed' && x.status === 'True');
      if (ko !== undefined) return { etat: 'echec', ...(ko.reason !== undefined ? { raison: ko.reason } : {}) };
      return { etat: 'en-cours' };
    },
    async creer(job) {
      const r = await appel(
        'PATCH',
        `${chemin(job.metadata.namespace ?? '', job.metadata.name)}?fieldManager=souverain-moteur&force=true`,
        job,
        'application/apply-patch+yaml',
      );
      if (r.statut !== 200 && r.statut !== 201)
        throw new Error(`API Kubernetes : création du Job (${String(r.statut)}) ${r.corps.slice(0, 300)}`);
    },
  };
}

export type { ObjetKube };
