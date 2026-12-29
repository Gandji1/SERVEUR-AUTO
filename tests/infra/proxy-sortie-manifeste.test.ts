/**
 * T5-01 — manifeste du proxy de sortie (SVC-11, APP-12, ENG-10) : image figée par empreinte, sortie du proxy qui exclut
 * les adresses internes, refus entrant par défaut, aucun secret créé, droits du réconciliateur bornés.
 */
import { readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
import { describe, expect, it } from 'vitest';
import { RESERVEES_V4 } from '../../apps/api/src/http/sortie.js';

interface Conteneur {
  name: string;
  image: string;
  securityContext: { allowPrivilegeEscalation: boolean; capabilities: { drop: string[] } };
  env?: { name: string; valueFrom?: { secretKeyRef?: { name: string; key: string } } }[];
}
interface Objet {
  kind: string;
  metadata: { name: string };
  spec?: {
    podSelector?: unknown;
    policyTypes?: string[];
    egress?: { to: { ipBlock?: { cidr: string; except?: string[] } }[] }[];
    template?: { spec: { shareProcessNamespace?: boolean; containers: Conteneur[] } };
  };
  rules?: { resources: string[]; verbs: string[] }[];
}
const CHEMIN = new URL('../../infra/proxy-sortie/proxy-sortie.yaml', import.meta.url);
const texte = readFileSync(CHEMIN, 'utf8');
const objets = parseAllDocuments(texte).map((d) => d.toJS() as Objet);
const de = (kind: string, nom?: string): Objet => {
  const o = objets.find((x) => x.kind === kind && (nom === undefined || x.metadata.name === nom));
  if (o === undefined) throw new Error(`absent : ${kind}`);
  return o;
};
const pod = () => {
  const s = de('Deployment').spec?.template?.spec;
  if (s === undefined) throw new Error('pod absent');
  return s;
};

describe('SVC-11, APP-12 — manifeste du proxy de sortie', () => {
  it('SVC-11 : Squid est figé par empreinte ; le réconciliateur partage l’espace de processus (rechargement par signal)', () => {
    const s = pod();
    expect(s.containers.find((c) => c.name === 'squid')?.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(s.shareProcessNamespace).toBe(true);
    for (const c of s.containers) {
      expect(c.securityContext.allowPrivilegeEscalation).toBe(false);
      expect(c.securityContext.capabilities.drop).toEqual(['ALL']);
    }
  });

  it('APP-12 : le proxy n’accepte rien par défaut (les entrées sont posées par application) et sa sortie exclut chaque plage réservée', () => {
    expect(de('NetworkPolicy', 'refus-entrant').spec).toMatchObject({ podSelector: {}, policyTypes: ['Ingress'] });
    const regles = de('NetworkPolicy', 'sortie-proxy').spec?.egress ?? [];
    const internet = regles.flatMap((r) => r.to).find((t) => t.ipBlock?.cidr === '0.0.0.0/0');
    const exclues = internet?.ipBlock?.except ?? [];
    for (const plage of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '127.0.0.0/8'])
      expect(exclues, plage).toContain(plage);
    // Même liste, même sens : chaque plage v4 réservée de l'API figure, exactement, dans l'exclusion du manifeste.
    expect([...exclues].sort()).toEqual(RESERVEES_V4.map(([a, n]) => `${a}/${String(n)}`).sort());
  });

  it('ENG-10 : aucun Secret n’est créé par le manifeste ; l’URL PostgreSQL est seulement référencée', () => {
    expect(objets.some((o) => o.kind === 'Secret')).toBe(false);
    const env = pod().containers.find((c) => c.name === 'reconciliateur')?.env ?? [];
    expect(env.find((e) => e.name === 'SOUVERAIN_PG_APP')?.valueFrom?.secretKeyRef).toEqual({
      name: 'proxy-sortie-pg',
      key: 'url',
    });
    expect(texte).not.toMatch(/postgres(ql)?:\/\//);
  });

  it('SVC-11 : le réconciliateur n’a de droits que sur les politiques réseau, les configurations et les services', () => {
    const r = de('ClusterRole').rules ?? [];
    expect(r.flatMap((x) => x.resources).sort()).toEqual(['configmaps', 'networkpolicies', 'services']);
    expect(r.flatMap((x) => x.verbs)).not.toContain('*');
  });
});
