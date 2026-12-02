import { randomBytes } from 'node:crypto';
import { request } from 'node:https';
import { ETIQUETTE_NOEUD, TEINTE_NON_ADMIS, TEINTE_QUARANTAINE, type PorteGrappe } from '../domaine/noeuds.js';

/**
 * PorteGrappe par l'API Kubernetes de la région (CLU-04, E-20). Jetons d'amorçage : Secrets
 * `bootstrap.kubernetes.io/token` du groupe des nœuds k3s, expirants, un par nœud (étiquette), supprimés dès
 * l'adhésion ; jeton remis au format k3s `K10<empreinte de l'AC>::<id>.<secret>` (l'agent vérifie l'AC).
 */
export interface AccesKubernetes {
  readonly serveur: string;
  readonly ca: Buffer;
  /** Compte de service (dans la grappe) ou certificat client (simulation, administration). */
  /** Relu à chaque appel : le jeton projeté du compte de service est renouvelé par le kubelet. */
  readonly jeton?: () => string;
  readonly cert?: Buffer;
  readonly cle?: Buffer;
  /** SHA-256 hexadécimal de l'AC des serveurs k3s (server-ca.crt), épinglé par l'agent. */
  readonly empreinteAc: string;
}

const NS = 'kube-system';
const nomSecret = (id: string): string => `bootstrap-token-${id}`;
/** CLU-08 : liste de révocation lue par la politique d'admission (infra/grappe/identites-revoquees.yaml). */
const LISTE_REVOCATION = 'souverain-identites-revoquees';

export function grappeKubernetes(a: AccesKubernetes): PorteGrappe {
  const appel = (
    methode: string,
    chemin: string,
    corps?: unknown,
    type = 'application/json',
  ): Promise<{ statut: number; corps: string }> =>
    new Promise((ok, ko) => {
      const u = new URL(chemin, a.serveur);
      const req = request(
        {
          method: methode,
          hostname: u.hostname,
          port: u.port,
          path: u.pathname + u.search,
          ca: a.ca,
          ...(a.cert !== undefined && a.cle !== undefined ? { cert: a.cert, key: a.cle } : {}),
          headers: {
            'content-type': type,
            ...(a.jeton !== undefined ? { authorization: `Bearer ${a.jeton()}` } : {}),
          },
          timeout: 10_000,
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
    if (!permis.includes(r.statut)) throw new Error(`API Kubernetes : ${quoi} (${String(r.statut)})`);
  };
  const secretsDuNoeud = async (noeudId: string): Promise<string[]> => {
    const r = await appel(
      'GET',
      `/api/v1/namespaces/${NS}/secrets?labelSelector=${encodeURIComponent(`${ETIQUETTE_NOEUD}=${noeudId}`)}`,
    );
    exiger(r, [200], 'lecture des jetons d’amorçage');
    return (JSON.parse(r.corps) as { items: { metadata: { name: string } }[] }).items.map((x) => x.metadata.name);
  };
  return {
    async creerJetonAmorcage(noeudId, ttlS) {
      const id = randomBytes(8)
        .toString('hex')
        .slice(0, 6)
        .replace(/^[0-9]/, 'a');
      const secret = randomBytes(16).toString('hex').slice(0, 16);
      const r = await appel('POST', `/api/v1/namespaces/${NS}/secrets`, {
        apiVersion: 'v1',
        kind: 'Secret',
        type: 'bootstrap.kubernetes.io/token',
        metadata: { name: nomSecret(id), namespace: NS, labels: { [ETIQUETTE_NOEUD]: noeudId } },
        stringData: {
          'token-id': id,
          'token-secret': secret,
          expiration: new Date(Date.now() + ttlS * 1000).toISOString().replace(/\.\d+Z$/, 'Z'),
          'usage-bootstrap-authentication': 'true',
          'usage-bootstrap-signing': 'true',
          'auth-extra-groups': 'system:bootstrappers:k3s:default-node-token',
          description: `souverainnet ${noeudId}`,
        },
      });
      exiger(r, [201], 'création du jeton d’amorçage');
      return `K10${a.empreinteAc}::${id}.${secret}`;
    },
    async supprimerJetonAmorcage(noeudId) {
      for (const nom of await secretsDuNoeud(noeudId))
        exiger(await appel('DELETE', `/api/v1/namespaces/${NS}/secrets/${nom}`), [200, 404], 'suppression du jeton');
    },
    async etatNoeud(nomHote) {
      const r = await appel('GET', `/api/v1/nodes/${encodeURIComponent(nomHote)}`);
      if (r.statut === 404) return { present: false, pret: false };
      exiger(r, [200], 'lecture du nœud');
      const n = JSON.parse(r.corps) as {
        metadata: { labels?: Record<string, string> };
        status?: { conditions?: { type: string; status: string }[] };
      };
      const etiquette = n.metadata.labels?.[ETIQUETTE_NOEUD];
      return {
        present: true,
        pret: n.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True') === true,
        ...(etiquette !== undefined ? { noeudId: etiquette } : {}),
      };
    },
    async leverTeinte(nomHote) {
      const r = await appel('GET', `/api/v1/nodes/${encodeURIComponent(nomHote)}`);
      exiger(r, [200], 'lecture du nœud');
      const teintes = ((JSON.parse(r.corps) as { spec?: { taints?: { key: string }[] } }).spec?.taints ?? []).filter(
        (t) => t.key !== TEINTE_NON_ADMIS,
      );
      exiger(
        await appel(
          'PATCH',
          `/api/v1/nodes/${encodeURIComponent(nomHote)}`,
          { spec: { taints: teintes } },
          'application/merge-patch+json',
        ),
        [200],
        'levée de la teinte',
      );
    },
    async listerNoeudsGrappe() {
      const r = await appel('GET', '/api/v1/nodes');
      exiger(r, [200], 'liste des nœuds');
      return (
        JSON.parse(r.corps) as { items: { metadata: { name: string; labels?: Record<string, string> } }[] }
      ).items.map((n) => {
        const id = n.metadata.labels?.[ETIQUETTE_NOEUD];
        return {
          nom: n.metadata.name,
          ...(id !== undefined ? { noeudId: id } : {}),
          serveur: n.metadata.labels?.['node-role.kubernetes.io/control-plane'] === 'true',
        };
      });
    },
    async retirerNoeud(nomHote) {
      const chemin = `/api/v1/nodes/${encodeURIComponent(nomHote)}`;
      const r = await appel('GET', chemin);
      if (r.statut === 200) {
        const teintes = (JSON.parse(r.corps) as { spec?: { taints?: { key: string }[] } }).spec?.taints ?? [];
        const isole = {
          spec: {
            unschedulable: true,
            taints: [
              ...teintes.filter((t) => t.key !== TEINTE_QUARANTAINE),
              { key: TEINTE_QUARANTAINE, value: 'true', effect: 'NoExecute' },
            ],
          },
        };
        exiger(await appel('PATCH', chemin, isole, 'application/merge-patch+json'), [200, 404], 'isolement du nœud');
      }
      exiger(await appel('DELETE', chemin), [200, 404], 'retrait du nœud');
      exiger(
        await appel('DELETE', `/api/v1/namespaces/${NS}/secrets/${encodeURIComponent(`${nomHote}.node-password.k3s`)}`),
        [200, 404],
        'mot de passe du nœud',
      );
    },
    async revoquerIdentites(revoquees) {
      // La liste entière est réécrite : la base du plan de contrôle est la source de vérité (INV-05), donc
      // une réhabilitation retire aussi l'identité. Remplacement (PUT) et non fusion : un PATCH de fusion
      // n'enlèverait jamais une clé.
      const chemin = `/api/v1/namespaces/${NS}/configmaps/${LISTE_REVOCATION}`;
      const data = Object.fromEntries(
        [...revoquees].sort((x, y) => x.nom.localeCompare(y.nom)).map((r) => [r.nom, r.motif]),
      );
      const r = await appel('GET', chemin);
      if (r.statut === 404) {
        exiger(
          await appel('POST', `/api/v1/namespaces/${NS}/configmaps`, {
            apiVersion: 'v1',
            kind: 'ConfigMap',
            metadata: {
              name: LISTE_REVOCATION,
              namespace: NS,
              labels: { 'souverain.internal/role': 'identites-revoquees' },
            },
            data,
          }),
          [201],
          'création de la liste de révocation',
        );
        return;
      }
      exiger(r, [200], 'lecture de la liste de révocation');
      const actuel = JSON.parse(r.corps) as { metadata: Record<string, unknown>; data?: Record<string, string> };
      // Rien à écrire si la liste est déjà celle attendue : la réconciliation passe à chaque cycle.
      if (JSON.stringify(actuel.data ?? {}) === JSON.stringify(data)) return;
      exiger(
        await appel('PUT', chemin, { apiVersion: 'v1', kind: 'ConfigMap', metadata: actuel.metadata, data }),
        [200],
        'écriture de la liste de révocation',
      );
    },
  };
}
