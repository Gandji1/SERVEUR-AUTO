import { request } from 'node:https';
import type { EtatDeploiement, ObjetKube, PorteEspaces } from '../domaine/deploiement.js';

/**
 * PorteEspaces par l'API Kubernetes de la région (APP-01, APP-06). Écritures par « server-side apply » : rejouer
 * une étape donne le même état (INV-07). Aucun accès à un autre espace que ceux du moteur : les chemins sont
 * construits ici, jamais fournis par l'appelant.
 */
export interface AccesApi {
  readonly serveur: string;
  readonly ca: Buffer;
  readonly jeton?: () => string;
  readonly cert?: Buffer;
  readonly cle?: Buffer;
}

const RESSOURCES: Readonly<Record<string, { groupe: string; pluriel: string; espace: boolean }>> = {
  Namespace: { groupe: 'api/v1', pluriel: 'namespaces', espace: false },
  ServiceAccount: { groupe: 'api/v1', pluriel: 'serviceaccounts', espace: true },
  Service: { groupe: 'api/v1', pluriel: 'services', espace: true },
  ResourceQuota: { groupe: 'api/v1', pluriel: 'resourcequotas', espace: true },
  LimitRange: { groupe: 'api/v1', pluriel: 'limitranges', espace: true },
  ConfigMap: { groupe: 'api/v1', pluriel: 'configmaps', espace: true },
  NetworkPolicy: { groupe: 'apis/networking.k8s.io/v1', pluriel: 'networkpolicies', espace: true },
  Deployment: { groupe: 'apis/apps/v1', pluriel: 'deployments', espace: true },
};

function chemin(kind: string, espace: string | undefined, nom: string): string {
  const r = RESSOURCES[kind];
  if (r === undefined) throw new Error(`type Kubernetes non géré : ${kind}`);
  const seg = (v: string): string => encodeURIComponent(v);
  return r.espace
    ? `/${r.groupe}/namespaces/${seg(espace ?? '')}/${r.pluriel}/${seg(nom)}`
    : `/${r.groupe}/${r.pluriel}/${seg(nom)}`;
}

export function espacesKubernetes(a: AccesApi): PorteEspaces {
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
  const exiger = (r: { statut: number; corps: string }, permis: readonly number[], quoi: string): void => {
    if (!permis.includes(r.statut))
      throw new Error(`API Kubernetes : ${quoi} (${String(r.statut)}) ${r.corps.slice(0, 400)}`);
  };
  const pause = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
  return {
    async appliquer(objets) {
      for (const o of objets) {
        const ch = chemin(o.kind, o.metadata.namespace, o.metadata.name);
        exiger(
          await appel('PATCH', `${ch}?fieldManager=souverain-moteur&force=true`, o, 'application/apply-patch+yaml'),
          [200, 201],
          `application de ${o.kind}/${o.metadata.name}`,
        );
      }
    },
    async supprimer(kind, espace, nom) {
      exiger(await appel('DELETE', chemin(kind, espace, nom)), [200, 202, 404], `suppression de ${kind}/${nom}`);
    },
    async supprimerEspace(nom) {
      exiger(
        await appel('DELETE', chemin('Namespace', undefined, nom)),
        [200, 202, 404],
        `suppression de l’espace ${nom}`,
      );
      // Un espace « Terminating » n'est pas retiré : la compensation n'est faite que lorsqu'il a disparu.
      for (const fin = Date.now() + 120_000; Date.now() < fin;) {
        const r = await appel('GET', chemin('Namespace', undefined, nom));
        if (r.statut === 404) return;
        exiger(r, [200], `lecture de l’espace ${nom}`);
        await pause(1000);
      }
      throw new Error(`l’espace ${nom} n’a pas disparu dans le délai`);
    },
    async espaceExiste(nom) {
      const r = await appel('GET', chemin('Namespace', undefined, nom));
      if (r.statut === 404) return false;
      exiger(r, [200], `lecture de l’espace ${nom}`);
      return true;
    },
    async adresseService(espace, nom) {
      const r = await appel('GET', chemin('Service', espace, nom));
      if (r.statut === 404) return undefined;
      exiger(r, [200], `lecture du service ${nom}`);
      const ip = (JSON.parse(r.corps) as { spec?: { clusterIP?: string } }).spec?.clusterIP;
      return ip === undefined || ip === '' || ip === 'None' ? undefined : ip;
    },
    async etatDeploiement(espace, nom): Promise<EtatDeploiement | undefined> {
      const r = await appel('GET', chemin('Deployment', espace, nom));
      if (r.statut === 404) return undefined;
      exiger(r, [200], `lecture du déploiement ${nom}`);
      const d = JSON.parse(r.corps) as {
        metadata: { generation: number };
        spec: {
          replicas: number;
          template: { metadata?: { annotations?: Record<string, string> }; spec: { containers: { image: string }[] } };
        };
        status?: {
          observedGeneration?: number;
          replicas?: number;
          updatedReplicas?: number;
          availableReplicas?: number;
          readyReplicas?: number;
          conditions?: { type: string; status: string; reason?: string }[];
        };
      };
      const s = d.status ?? {};
      return {
        generation: d.metadata.generation,
        generationObservee: s.observedGeneration ?? 0,
        souhaitees: d.spec.replicas,
        presentes: s.replicas ?? 0,
        misesAJour: s.updatedReplicas ?? 0,
        disponibles: s.availableReplicas ?? 0,
        // Une condition lue avant que le contrôleur ait observé la dernière génération est périmée : pas de verdict.
        delaiDepasse:
          (s.observedGeneration ?? 0) >= d.metadata.generation &&
          s.conditions?.some((c) => c.type === 'Progressing' && c.reason === 'ProgressDeadlineExceeded') === true,
        image: d.spec.template.spec.containers[0]?.image ?? '',
        ...(d.spec.template.metadata?.annotations?.['souverain.internal/redemarrage'] !== undefined
          ? { redemarrage: d.spec.template.metadata.annotations['souverain.internal/redemarrage'] }
          : {}),
      };
    },
  };
}

export type { ObjetKube };
