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
type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- documents YAML quelconques
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');
const docs = (t: string): Doc[] => parseAllDocuments(t).map((d) => d.toJSON() as Doc);
const politiques = docs(lire('infra/platform/admission/politique-locataires.yaml')).filter(
  (d) => d['kind'] === 'ClusterPolicy',
);
const regles = politiques.flatMap((p) => p['spec'].rules as Doc[]);
const rendu = (...args: string[]): Doc[] =>
  docs(
    execFileSync('node', [join(R, 'infra/platform/admission/kyverno/rendre.mjs'), ...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }),
  );

describe('SEC-11 — politiques Kyverno : échec fermé et signatures', () => {
  it('SEC-11 : deux ClusterPolicy, toutes en échec fermé (failurePolicy Fail) et en blocage (Enforce), sur les seuls espaces de locataires', () => {
    expect(politiques.map((p) => p['metadata'].name).sort()).toEqual([
      'souverain-charges-locataires',
      'souverain-signatures-images',
    ]);
    for (const p of politiques) {
      expect(p['spec'].failurePolicy, `${p['metadata'].name} : échec ouvert`).toBe('Fail');
      expect(p['spec'].validationFailureAction, `${p['metadata'].name} : audit seulement`).toBe('Enforce');
    }
    for (const r of regles) {
      const sel = r['match'].any[0].resources.namespaceSelector.matchLabels;
      expect(sel, r['name']).toEqual({ 'souverain.internal/locataire': 'true' });
    }
  });

  it('SEC-11 : toute image est vérifiée (cosign, clés du MOA en configuration, ni Rekor ni Fulcio publics, signature exigée)', () => {
    const v = regles.find((r) => r['name'] === 'signature-cosign');
    expect(v, 'la vérification des signatures est absente').toBeDefined();
    expect(v?.['verifyImages']).toHaveLength(1);
    const vi = v?.['verifyImages'][0];
    expect(vi.imageReferences).toEqual(['*']);
    expect(vi.type).toBe('Cosign');
    expect(vi.required).toBe(true);
    const cle = vi.attestors[0].entries[0].keys;
    expect(cle.publicKeys).toContain('cles.data.cles');
    expect(cle.rekor.ignoreTlog, 'journal public de transparence interrogé (E-19)').toBe(true);
    expect(cle.ctlog.ignoreSCT).toBe(true);
    // Aucune clé, privée ou publique, dans le dépôt : les clés sont une configuration posée par le plan de contrôle.
    const texte = lire('infra/platform/admission/politique-locataires.yaml');
    expect(texte).not.toMatch(/BEGIN (EC |RSA )?PRIVATE KEY|BEGIN PUBLIC KEY/);
    const cm = docs(texte).find((d) => d['kind'] === 'ConfigMap' && d['metadata'].name === 'souverain-cles-cosign');
    expect(cm?.['data'].cles, 'des clés sont écrites dans le dépôt').toBe('');
  });

  it('SEC-11, APP-11, APP-13, APP-14, APP-15 : chaque règle de l’ancienne politique native est portée par une règle Kyverno', () => {
    const noms = regles.map((r) => r['name'] as string).sort();
    expect(noms).toEqual(
      [
        'aucun-conteneur-privilegie',
        'aucun-montage-hote',
        'aucun-partage-hote',
        'capacites-retirees',
        'code-non-verifie-sous-gvisor',
        'compte-de-service-propre',
        'debit-de-sortie',
        'execution-non-privilegiee',
        'image-par-empreinte',
        'limites-par-conteneur',
        'pas-d-elevation',
        'registre-ecosysteme',
        'signature-cosign',
      ].sort(),
    );
    const texte = lire('infra/platform/admission/politique-locataires.yaml');
    expect(texte).toContain('[0-9a-f]{64}');
    expect(texte).toContain('100M');
  });

  it('SEC-11 : une seule technologie d’admission pour les locataires — plus de ValidatingAdmissionPolicy dans la politique des locataires (INV-06)', () => {
    expect(lire('infra/platform/admission/politique-locataires.yaml')).not.toContain('ValidatingAdmissionPolicy');
  });
});

describe('SEC-11 — manifeste Kyverno rendu', () => {
  const verrou = lire('versions.lock');
  const empreinte = (s: string): string =>
    new RegExp(`\\[${s}\\]\\n(?:(?!\\[).*\\n)*?empreinte = (sha256:[0-9a-f]{64})`).exec(verrou)?.[1] ?? 'ABSENTE';

  it('SEC-11 : toutes les images sont désignées par l’empreinte de versions.lock', () => {
    const images = rendu()
      .filter((d) => d['kind'] === 'Deployment')
      .flatMap((d) => [...(d['spec'].template.spec.initContainers ?? []), ...d['spec'].template.spec.containers])
      .map((c: Doc) => c['image'] as string);
    expect(images).toHaveLength(5);
    const attendues = ['kyverno', 'kyverno-pre', 'kyverno-background', 'kyverno-cleanup', 'kyverno-reports'].map(empreinte);
    for (const e of attendues) expect(images.filter((i) => i.endsWith(`@${e}`)), e).toHaveLength(1);
    for (const i of images) expect(i).toMatch(/^ghcr\.io\/kyverno\/[a-z-]+@sha256:[0-9a-f]{64}$/);
    // Miroir interne en production.
    expect(rendu('--miroir', 'miroir.souverain.internal/kyverno').every((d) => d['kind'] !== 'Deployment' || JSON.stringify(d).includes('miroir.souverain.internal/kyverno/'))).toBe(true);
  });

  it('SEC-11 : le webhook ne couvre que les espaces de locataires, jamais kyverno ni kube-system ; aucun registre non chiffré, aucune exception, aucun échec ouvert forcé', () => {
    const d = rendu();
    const cm = d.find((x) => x['kind'] === 'ConfigMap' && x['metadata'].name === 'kyverno');
    const sel = JSON.parse(cm?.['data'].webhooks).namespaceSelector.matchExpressions as Doc[];
    expect(sel).toContainEqual({ key: 'souverain.internal/locataire', operator: 'In', values: ['true'] });
    expect(sel).toContainEqual({ key: 'kubernetes.io/metadata.name', operator: 'NotIn', values: ['kyverno', 'kube-system'] });
    const adm = d.find((x) => x['kind'] === 'Deployment' && x['metadata'].name === 'kyverno-admission-controller');
    const args = adm?.['spec'].template.spec.containers[0].args as string[];
    for (const a of ['--allowInsecureRegistry=false', '--enablePolicyException=false', '--forceFailurePolicyIgnore=false', '--generateValidatingAdmissionPolicy=false', '--imageVerifyCacheEnabled=false'])
      expect(args, a).toContain(a);
    expect(adm?.['spec'].replicas, 'un seul réplica pour une admission en échec fermé').toBeGreaterThanOrEqual(2);
    // Seule l'autorité interne est de confiance (E-19) : SSL_CERT_FILE désigne le fichier de la ConfigMap.
    expect(adm?.['spec'].template.spec.containers[0].env).toContainEqual({ name: 'SSL_CERT_FILE', value: '/etc/souverain/ca/ca.crt' });
  });

  it('SEC-11 : aucun rôle Kyverno n’est agrégé vers admin, edit ou view (un locataire n’a aucune prise sur les politiques et exceptions)', () => {
    for (const r of rendu().filter((x) => x['kind'] === 'ClusterRole'))
      for (const k of Object.keys(r['metadata'].labels ?? {}))
        expect(k, r['metadata'].name).not.toMatch(/^rbac\.authorization\.k8s\.io\/aggregate-to-/);
  });

  it('SEC-11 : la publication amont n’a pas été retouchée (empreinte)', () => {
    const r = execFileSync('sha256sum', ['-c', '--quiet', 'infra/platform/admission/kyverno/kyverno-1.20.0.yaml.sha256'], { cwd: R });
    expect(r.length).toBe(0);
  });
});
