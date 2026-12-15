// SEC-11, E-28, ADR-32 — rend le manifeste d'installation de Kyverno à partir de la publication amont
// (kyverno-1.20.0.yaml, jamais modifiée sur disque : son empreinte est contrôlée ci-dessous).
// Usage : node rendre.mjs [--miroir <préfixe>] [--replicas <n>]   (le manifeste rendu sort sur la sortie standard)
//
// Ce que le rendu change par rapport à la publication amont, et seulement cela :
//  1. images : par EMPREINTE de versions.lock (SEC-11), depuis ghcr.io/kyverno ou le miroir interne (--miroir) ;
//  2. webhook : n'admet que les espaces de locataires (étiquette souverain.internal/locataire=true), jamais
//     kyverno ni kube-system — un arrêt de Kyverno (échec fermé) ne bloque donc pas la plateforme (E-28 §4) ;
//  3. aucun cache de vérification des signatures (un retrait de clé est immédiat) ; Kyverno ne génère aucune ValidatingAdmissionPolicy : une seule technologie d'admission (INV-06) ;
//  4. aucun registre non chiffré, aucune exception de politique, aucun forçage de l'échec ouvert (vérifié) ;
//  5. confiance du registre : seule l'autorité interne (ConfigMap kyverno/souverain-ca-interne, clé ca.crt,
//     SSL_CERT_FILE) — aucune autorité publique, donc aucun accès à un service public (E-19) ;
//  6. les rôles agrégés vers admin/edit/view sont retirés : un locataire ne lit ni n'écrit aucune ressource Kyverno ;
//  7. disponibilité : 3 réplicas du contrôleur d'admission et un budget de disruption (échec fermé).
/* global process, URL */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseAllDocuments, stringify } from 'yaml';

const ICI = new URL('./', import.meta.url).pathname;
const RACINE = new URL('../../../../', import.meta.url).pathname;
const AMONT = `${ICI}kyverno-1.20.0.yaml`;

const arg = (nom, defaut) => {
  const i = process.argv.indexOf(`--${nom}`);
  return i < 0 ? defaut : process.argv[i + 1];
};
const miroir = arg('miroir', 'ghcr.io/kyverno').replace(/\/$/, '');
const replicas = Number(arg('replicas', '3'));

const texte = readFileSync(AMONT, 'utf8');
const attendue = readFileSync(`${AMONT}.sha256`, 'utf8').split(/\s+/)[0];
if (createHash('sha256').update(texte).digest('hex') !== attendue)
  throw new Error('kyverno-1.20.0.yaml ne correspond plus à son empreinte : publication amont altérée');

const verrou = readFileSync(`${RACINE}versions.lock`, 'utf8');
const empreinte = (section) => {
  const m = new RegExp(`^\\[${section}\\]\\n(?:(?!\\[).*\\n)*?empreinte = (sha256:[0-9a-f]{64})$`, 'm').exec(verrou);
  if (!m) throw new Error(`versions.lock : empreinte absente pour ${section}`);
  return m[1];
};
const IMAGES = {
  kyverno: ['kyverno', 'kyverno'],
  kyvernopre: ['kyvernopre', 'kyverno-pre'],
  'background-controller': ['background-controller', 'kyverno-background'],
  'cleanup-controller': ['cleanup-controller', 'kyverno-cleanup'],
  'reports-controller': ['reports-controller', 'kyverno-reports'],
};
const image = (ref) => {
  const m = /^reg\.kyverno\.io\/kyverno\/([a-z-]+):v1\.20\.0$/.exec(ref);
  const entree = m && IMAGES[m[1]];
  if (!entree) throw new Error(`image inattendue dans la publication amont : ${ref}`);
  return `${miroir}/${entree[0]}@${empreinte(entree[1])}`;
};

const docs = parseAllDocuments(texte).map((d) => d.toJS());
const SELECTEUR = {
  matchExpressions: [
    { key: 'souverain.internal/locataire', operator: 'In', values: ['true'] },
    { key: 'kubernetes.io/metadata.name', operator: 'NotIn', values: ['kyverno', 'kube-system'] },
  ],
};
const drapeau = (args, nom, valeur) => {
  const i = args.findIndex((a) => a === nom || a.startsWith(`${nom}=`));
  if (i < 0) args.push(`${nom}=${valeur}`);
  else args[i] = `${nom}=${valeur}`;
};
const exiger = (args, nom, valeur) => {
  if (!args.includes(`${nom}=${valeur}`)) throw new Error(`publication amont inattendue : ${nom}=${valeur} absent`);
};
const CA = { nom: 'souverain-ca-interne', dossier: '/etc/souverain/ca', fichier: 'ca.crt' };

for (const d of docs) {
  if (d.kind === 'Deployment') {
    const pod = d.spec.template.spec;
    for (const c of [...(pod.initContainers ?? []), ...pod.containers]) c.image = image(c.image);
    const nom = d.metadata.name;
    if (nom === 'kyverno-admission-controller' || nom === 'kyverno-reports-controller') {
      // La confiance du registre interne : seule son autorité, par SSL_CERT_FILE (Go ignore alors les racines publiques).
      const c = pod.containers[0];
      exiger(c.args, '--allowInsecureRegistry', 'false');
      exiger(c.args, '--enablePolicyException', 'false');
      c.env = [...(c.env ?? []), { name: 'SSL_CERT_FILE', value: `${CA.dossier}/${CA.fichier}` }];
      c.volumeMounts = [...(c.volumeMounts ?? []), { name: 'ca-interne', mountPath: CA.dossier, readOnly: true }];
      pod.volumes = [
        ...(pod.volumes ?? []),
        // optional : sans autorité fournie, aucune racine n'est de confiance et la vérification échoue FERMÉ.
        { name: 'ca-interne', configMap: { name: CA.nom, optional: true } },
      ];
    }
    if (nom === 'kyverno-admission-controller') {
      const c = pod.containers[0];
      exiger(c.args, '--forceFailurePolicyIgnore', 'false');
      drapeau(c.args, '--generateValidatingAdmissionPolicy', 'false');
      // Une clé retirée de la configuration ou une signature révoquée prend effet AU PLUS TÔT : pas de cache de vérification.
      drapeau(c.args, '--imageVerifyCacheEnabled', 'false');
      d.spec.replicas = replicas;
    }
  }
  if (d.kind === 'ConfigMap' && d.metadata.name === 'kyverno' && d.metadata.namespace === 'kyverno') {
    d.data.webhooks = JSON.stringify({ namespaceSelector: SELECTEUR });
    d.data.enableDefaultRegistryMutation = 'false';
  }
  if (d.kind === 'ClusterRole' && d.metadata.labels !== undefined)
    d.metadata.labels = Object.fromEntries(
      Object.entries(d.metadata.labels).filter(([k]) => !k.startsWith('rbac.authorization.k8s.io/aggregate-to-')),
    );
}

docs.push(
  {
    apiVersion: 'policy/v1',
    kind: 'PodDisruptionBudget',
    metadata: { name: 'kyverno-admission-controller', namespace: 'kyverno' },
    spec: {
      minAvailable: Math.max(1, replicas - 1),
      selector: {
        matchLabels: {
          'app.kubernetes.io/component': 'admission-controller',
          'app.kubernetes.io/instance': 'kyverno',
          'app.kubernetes.io/part-of': 'kyverno',
        },
      },
    },
  },
  {
    // Autorité de confiance du registre interne : le plan de contrôle y écrit le certificat de l'autorité interne (PKI).
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: CA.nom, namespace: 'kyverno', labels: { 'souverain.internal/role': 'ca-registre' } },
    data: {},
  },
);

process.stdout.write(docs.map((d) => `---\n${stringify(d, { lineWidth: 0 })}`).join(''));
