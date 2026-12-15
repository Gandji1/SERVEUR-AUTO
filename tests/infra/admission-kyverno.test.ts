/**
 * SEC-11 (E-28, ADR-32, D39) — contrôle de COHÉRENCE des fichiers d'admission Kyverno, sans grappe : l'échec fermé,
 * la vérification des signatures et le manifeste d'installation rendu. Le comportement réel (images refusées,
 * webhook injoignable, locataire sans prise sur la politique) est prouvé par tests/grappe/admission.test.ts sur
 * une grappe k3d. Ces essais détectent le retrait d'une règle ou l'ouverture de l'échec.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

const R = new URL('../../', import.meta.url).pathname;
type Doc = Record<string, unknown>;
/** Descend dans un document par un chemin « a.b.0.c » ; undefined si un maillon manque. */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- le type est celui que l'appelant attend
function au<T>(d: unknown, chemin: string): T {
  let c: unknown = d;
  for (const k of chemin.split('.')) c = typeof c === 'object' && c !== null ? (c as Doc)[k] : undefined;
  return c as T;
}
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');
const docs = (t: string): Doc[] => parseAllDocuments(t).map((d) => d.toJSON() as Doc);
const FICHIER = 'infra/platform/admission/politique-locataires.yaml';
const politiques = docs(lire(FICHIER)).filter(
  (d) => d['kind'] === 'ImageValidatingPolicy' || d['kind'] === 'ValidatingPolicy',
);
const ivp = politiques.find((p) => p['kind'] === 'ImageValidatingPolicy');
const vp = politiques.find((p) => p['kind'] === 'ValidatingPolicy');
const validations = au<{ message: string; expression: string }[]>(vp, 'spec.validations');
const rendu = (...args: string[]): Doc[] =>
  docs(
    execFileSync('node', [join(R, 'infra/platform/admission/kyverno/rendre.mjs'), ...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
const nom = (d: unknown): string => au<string>(d, 'metadata.name');

describe('SEC-11 — politiques Kyverno : échec fermé et signatures', () => {
  it('SEC-11 : une ImageValidatingPolicy et une ValidatingPolicy, en échec fermé (failurePolicy Fail) et en blocage (Deny), sur les seuls espaces de locataires', () => {
    expect(politiques.map(nom).sort()).toEqual(['souverain-charges-locataires', 'souverain-signatures-images']);
    expect(ivp).toBeDefined();
    expect(vp).toBeDefined();
    for (const p of politiques) {
      expect(au<string>(p, 'spec.failurePolicy'), `${nom(p)} : échec ouvert`).toBe('Fail');
      expect(au<string[]>(p, 'spec.validationActions'), `${nom(p)} : audit seulement`).toEqual(['Deny']);
      expect(au<unknown>(p, 'spec.matchConstraints.namespaceSelector.matchLabels')).toEqual({
        'souverain.internal/locataire': 'true',
      });
      expect(au<string[]>(p, 'spec.matchConstraints.resourceRules.0.resources')).toEqual(['pods']);
      expect(au<boolean>(p, 'spec.evaluation.admission.enabled')).toBe(true);
    }
  });

  it('SEC-11 : toute image est vérifiée (cosign, clés du MOA en configuration, ni Rekor ni Fulcio publics, signature exigée)', () => {
    expect(au<unknown>(ivp, 'spec.matchImageReferences')).toEqual([{ glob: '*' }]);
    expect(au<boolean>(ivp, 'spec.validationConfigurations.required'), 'signature facultative').toBe(true);
    expect(au<boolean>(ivp, 'spec.validationConfigurations.verifyDigest')).toBe(true);
    const moas = au<Doc[]>(ivp, 'spec.attestors');
    expect(moas.map((a) => a['name'])).toEqual(['moa1', 'moa2', 'moa3']);
    moas.forEach((moa, i) => {
      expect(au<string>(moa, 'cosign.key.expression')).toContain(`variables.cles.data['cle-${String(i + 1)}']`);
      expect(
        au<boolean>(moa, 'cosign.ctlog.insecureIgnoreTlog'),
        'journal public de transparence interrogé (E-19)',
      ).toBe(true);
      expect(au<boolean>(moa, 'cosign.ctlog.insecureIgnoreSCT')).toBe(true);
    });
    const v = JSON.stringify(au<unknown>(ivp, 'spec.validations'));
    expect(v).toContain('verifyImageSignatures');
    expect(v).toContain('images.containers');
    expect(
      au<boolean | undefined>(ivp, 'spec.credentials.allowInsecureRegistry') ?? false,
      'registre non chiffré',
    ).toBe(false);
    // Aucune clé, privée ou publique, dans le dépôt : les clés sont une configuration posée par le plan de contrôle.
    const texte = lire(FICHIER);
    expect(texte).not.toMatch(/BEGIN (EC |RSA )?PRIVATE KEY|BEGIN PUBLIC KEY/);
    const cm = docs(texte).find((d) => d['kind'] === 'ConfigMap' && nom(d) === 'souverain-cles-cosign');
    expect(Object.values(au<Doc>(cm, 'data')), 'des clés sont écrites dans le dépôt').toEqual(['', '', '']);
  });

  it('SEC-11, APP-11, APP-13, APP-14, APP-15 : chaque règle de l’ancienne politique native est portée par une validation Kyverno', () => {
    const exigees: [string, string][] = [
      ['SEC-11 : chaque image', '[0-9a-f]{64}'],
      ['SEC-11 : image hors', 'startsWith'],
      ['APP-13 : aucun conteneur privilégié', 'privileged'],
      ['APP-13 : allowPrivilegeEscalation', 'allowPrivilegeEscalation'],
      ['APP-13 : les capacités', "d == 'ALL'"],
      ['APP-13 : l’exécution', 'runAsNonRoot'],
      ['APP-13 : aucun montage', 'hostPath'],
      ['APP-13 : aucun partage', 'hostPID'],
      ['APP-11', "!= 'default'"],
      ['APP-15 : chaque conteneur', "'cpu' in c.resources.limits && 'memory' in c.resources.limits"],
      ['APP-15 : chaque pod déclare', "quantity('100M')"],
      ['APP-14', "'gvisor'"],
    ];
    for (const [message, extrait] of exigees) {
      const v = validations.find((x) => x.message.startsWith(message));
      expect(v, `validation absente : ${message}`).toBeDefined();
      expect(v?.expression, message).toContain(extrait);
    }
    expect(validations).toHaveLength(exigees.length);
  });

  it('SEC-11 : une seule technologie d’admission pour les locataires — plus de ValidatingAdmissionPolicy dans la politique des locataires (INV-06)', () => {
    expect(lire(FICHIER)).not.toContain('ValidatingAdmissionPolicy');
  });
});

describe('SEC-11 — manifeste Kyverno rendu', () => {
  const verrou = lire('versions.lock');
  const empreinte = (s: string): string =>
    new RegExp(`\\[${s}\\]\\n(?:(?!\\[).*\\n)*?empreinte = (sha256:[0-9a-f]{64})`).exec(verrou)?.[1] ?? 'ABSENTE';
  const conteneurs = (d: Doc): Doc[] => [
    ...(au<Doc[] | undefined>(d, 'spec.template.spec.initContainers') ?? []),
    ...au<Doc[]>(d, 'spec.template.spec.containers'),
  ];

  it('SEC-11 : toutes les images sont désignées par l’empreinte de versions.lock', () => {
    const images = rendu()
      .filter((d) => d['kind'] === 'Deployment')
      .flatMap(conteneurs)
      .map((c) => au<string>(c, 'image'));
    expect(images).toHaveLength(5);
    const attendues = ['kyverno', 'kyverno-pre', 'kyverno-background', 'kyverno-cleanup', 'kyverno-reports'].map(
      empreinte,
    );
    for (const e of attendues)
      expect(
        images.filter((i) => i.endsWith(`@${e}`)),
        e,
      ).toHaveLength(1);
    for (const i of images) expect(i).toMatch(/^ghcr\.io\/kyverno\/[a-z-]+@sha256:[0-9a-f]{64}$/);
    // Miroir interne en production.
    for (const d of rendu('--miroir', 'miroir.souverain.internal/kyverno').filter((x) => x['kind'] === 'Deployment'))
      for (const c of conteneurs(d)) expect(au<string>(c, 'image')).toMatch(/^miroir\.souverain\.internal\/kyverno\//);
  });

  it('SEC-11 : le webhook ne couvre que les espaces de locataires, jamais kyverno ni kube-system ; aucun registre non chiffré, aucune exception, aucun échec ouvert forcé', () => {
    const d = rendu();
    const cm = d.find((x) => x['kind'] === 'ConfigMap' && nom(x) === 'kyverno');
    const sel = au<{ namespaceSelector: { matchExpressions: unknown[] } }>(
      { x: JSON.parse(au<string>(cm, 'data.webhooks')) as unknown },
      'x',
    ).namespaceSelector.matchExpressions;
    expect(sel).toContainEqual({ key: 'souverain.internal/locataire', operator: 'In', values: ['true'] });
    expect(sel).toContainEqual({
      key: 'kubernetes.io/metadata.name',
      operator: 'NotIn',
      values: ['kyverno', 'kube-system'],
    });
    const adm = d.find((x) => x['kind'] === 'Deployment' && nom(x) === 'kyverno-admission-controller');
    const args = au<string[]>(adm, 'spec.template.spec.containers.0.args');
    for (const a of [
      '--allowInsecureRegistry=false',
      '--enablePolicyException=false',
      '--forceFailurePolicyIgnore=false',
      '--generateValidatingAdmissionPolicy=false',
      '--imageVerifyCacheEnabled=false',
    ])
      expect(args, a).toContain(a);
    expect(
      au<number>(adm, 'spec.replicas'),
      'un seul réplica pour une admission en échec fermé',
    ).toBeGreaterThanOrEqual(2);
    // Seule l'autorité interne est de confiance (E-19) : SSL_CERT_FILE désigne le fichier de la ConfigMap.
    expect(au<unknown[]>(adm, 'spec.template.spec.containers.0.env')).toContainEqual({
      name: 'SSL_CERT_FILE',
      value: '/etc/souverain/ca/ca.crt',
    });
  });

  it('SEC-11 : aucun rôle Kyverno n’est agrégé vers admin, edit ou view (un locataire n’a aucune prise sur les politiques et exceptions)', () => {
    for (const r of rendu().filter((x) => x['kind'] === 'ClusterRole'))
      for (const k of Object.keys(au<Doc | undefined>(r, 'metadata.labels') ?? {}))
        expect(k, nom(r)).not.toMatch(/^rbac\.authorization\.k8s\.io\/aggregate-to-/);
  });

  it('SEC-11 : la publication amont n’a pas été retouchée (empreinte)', () => {
    const r = execFileSync(
      'sha256sum',
      ['-c', '--quiet', 'infra/platform/admission/kyverno/kyverno-1.20.0.yaml.sha256'],
      {
        cwd: R,
      },
    );
    expect(r.length).toBe(0);
  });
});
