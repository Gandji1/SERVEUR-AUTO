/**
 * T2-10 — isolement et admission d'une application, sur la grappe simulée.
 * APP-11 : un espace par application, compte de service propre. APP-12 : réseau fermé par défaut, PROUVÉ par des
 * connexions réellement tentées (refusées, et une déclarée qui aboutit). APP-13 : profil restreint. APP-14 : règle
 * d'admission de la classe gVisor (l'isolation elle-même n'est pas prouvée ici). APP-15 : limites et quotas,
 * processus, processeur, mémoire et débit mesurés, et une application qui sature ne dégrade pas son voisin.
 * SEC-11 (E-28, ADR-32) : par KYVERNO, installé sur la grappe d'essai (infra/platform/admission/simulation.sh) en échec
 * fermé — image signée (cosign, clés du MOA, registre interne Zot en TLS), par empreinte, registre de l'écosystème, ni
 * privilège ni montage de l'hôte : refusés dans un espace de locataire. Grappe : SOUVERAIN_GRAPPE (défaut : la grappe
 * d'essai partagée) ; les clés de signature et l'autorité du registre sont ÉPHÉMÈRES (aucune clé du MOA).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as attente } from 'node:timers/promises';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleEphemere } from '../integration/outils/registre-essai.js';
import {
  attendreZotTls,
  demarrerZotTls,
  pousserImage,
  refLocale,
  signerImageTls,
  type ZotTls,
} from './outils/registre-tls.js';

const R = new URL('../../', import.meta.url).pathname;
const NOM = process.env['SOUVERAIN_GRAPPE'] ?? 'souverain-grappe-essai';
/** Registre interne d'essai (Zot, TLS) : son nom est celui de son conteneur, sur le réseau Docker de la grappe. */
const ZOT_NOM = `${NOM}-zot-adm`;
const REGISTRE = `${ZOT_NOM}:5000`;
/** Images d'essai : bac à sable et image à interpréteur et `nc` (sondes réseau, charges de saturation), poussées au Zot et SIGNÉES. */
const IMAGE_PAUSE = `${REGISTRE}/pause`;
const IMAGE_SONDE = `${REGISTRE}/busybox`;
const PAUSE_MIROIR =
  'mirror.gcr.io/rancher/mirrored-pause:3.10.2@sha256:f548e0e8e3dc1896ca956272154dde3314e8cc4fde0a57577ee9fa1c63f5baf4';
const BUSYBOX_MIROIR =
  'mirror.gcr.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec';
let empreintePause = '';
let empreinteSonde = '';
let zot: ZotTls;
/** Clés d'essai : A (celle de la configuration), B (seconde clé, rotation), I (inconnue du MOA). */
const cleA = cleEphemere();
const cleB = cleEphemere();
const cleInconnue = cleEphemere();
const APP = `e${randomBytes(3).toString('hex')}`;
const NS = `t-${APP}`;
/** Second locataire (voisin) et espace témoin, hors politique, qui prouve que les cibles sondées sont joignables. */
const APP2 = `e${randomBytes(3).toString('hex')}`;
const NS2 = `t-${APP2}`;
const NS_TEMOIN = `temoin-${APP}`;
const EXTERIEUR = `${NOM}-ext-${APP}`;
const NOEUD_VOISINS = `k3d-${NOM}-agent-0`;

const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
const kubectl = (...a: string[]): string => docker('exec', `k3d-${NOM}-server-1`, 'kubectl', ...a);
/** Applique un manifeste et rend le résultat, sans jeter : les refus sont le sujet de l'essai. */
const appliquer = (manifeste: string, aBlanc = false): { statut: number | null; sortie: string } => {
  // `aBlanc` : passe par toute l'admission du serveur (politiques comprises) sans rien créer.
  const options = aBlanc ? ['--dry-run=server'] : [];
  const r = spawnSync('docker', ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', 'apply', ...options, '-f', '-'], {
    input: manifeste,
    encoding: 'utf8',
  });
  return { statut: r.status, sortie: `${r.stdout}${r.stderr}` };
};

/** Pod conforme, dont l'essai dérive chaque variante fautive. */
const podConforme = (nom: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    apiVersion: 'v1',
    kind: 'Pod',
    // APP-15 : le débit de sortie est déclaré (exigé par la politique d'admission).
    metadata: { name: nom, namespace: NS, annotations: { 'kubernetes.io/egress-bandwidth': '10M' } },
    spec: {
      serviceAccountName: `app-${APP}`,
      securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: 'RuntimeDefault' } },
      containers: [
        {
          name: 'c',
          image: `${IMAGE_PAUSE}@${empreintePause}`,
          imagePullPolicy: 'Never',
          resources: { limits: { cpu: '100m', memory: '64Mi' }, requests: { cpu: '10m', memory: '32Mi' } },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
          },
        },
      ],
      ...extra,
    },
  });

/** Pod d'essai conforme (profil restreint, image par empreinte) qui exécute `commande` avec l'interpréteur de l'image. */
interface OptionsSonde {
  etiquettes?: Record<string, string>;
  debit?: string | undefined;
  cpu?: string;
  memoire?: string;
  noeud?: string;
  redemarrage?: 'Always' | 'Never';
}
const podSonde = (ns: string, app: string, nom: string, commande: string, o: OptionsSonde = {}): string =>
  JSON.stringify({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: nom,
      namespace: ns,
      labels: { sonde: nom, ...o.etiquettes },
      annotations: { 'kubernetes.io/egress-bandwidth': o.debit ?? '10M' },
    },
    spec: {
      serviceAccountName: `app-${app}`,
      restartPolicy: o.redemarrage ?? 'Never',
      ...(o.noeud === undefined ? {} : { nodeName: o.noeud }),
      securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: 'RuntimeDefault' } },
      containers: [
        {
          name: 'c',
          image: `${IMAGE_SONDE}@${empreinteSonde}`,
          imagePullPolicy: 'Never',
          command: ['sh', '-c', commande],
          resources: {
            limits: { cpu: o.cpu ?? '100m', memory: o.memoire ?? '64Mi' },
            requests: { cpu: '10m', memory: '16Mi' },
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
          },
        },
      ],
    },
  });

/** Écouteur persistant : répond « bonjour » à chaque connexion — la réponse reçue prouve une connexion de bout en bout. */
const ECOUTEUR = 'nc -lk -p 8080 -e echo bonjour';

const phase = (ns: string, nom: string): string =>
  kubectl('-n', ns, 'get', 'pod', nom, '-o', 'jsonpath={.status.phase}');
const ipPod = (ns: string, nom: string): string =>
  kubectl('-n', ns, 'get', 'pod', nom, '-o', 'jsonpath={.status.podIP}');
const attendrePod = (ns: string, nom: string): Promise<void> =>
  expect.poll(() => phase(ns, nom), { timeout: 150_000, interval: 2000 }).toBe('Running');
const creerPod = async (manifeste: string, ns: string, nom: string): Promise<void> => {
  const r = appliquer(manifeste);
  expect(r.statut, r.sortie).toBe(0);
  await attendrePod(ns, nom);
};

/** Exécute une commande DANS un pod. Un échec de l'exécution elle-même n'est jamais pris pour un refus réseau. */
const executer = (ns: string, pod: string, script: string): string => {
  const r = spawnSync(
    'docker',
    ['exec', `k3d-${NOM}-server-1`, 'kubectl', '-n', ns, 'exec', pod, '--', 'sh', '-c', script],
    { encoding: 'utf8' },
  );
  expect(r.status, `exec dans ${ns}/${pod} : ${r.stderr}`).toBe(0);
  return r.stdout.trim();
};
/** Une connexion TCP RÉELLEMENT tentée depuis un pod. `donnees` : l'écouteur doit répondre « bonjour ». */
const sonder = (ns: string, pod: string, hote: string, port: number, donnees = false): boolean => {
  const sortie = executer(
    ns,
    pod,
    donnees
      ? `[ "$(nc -w 3 ${hote} ${String(port)} </dev/null 2>/dev/null)" = bonjour ] && echo CONNECTE || echo ECHEC`
      : `nc -z -w 3 ${hote} ${String(port)} && echo CONNECTE || echo ECHEC`,
  );
  expect(['CONNECTE', 'ECHEC'], `sortie de sonde inattendue : ${sortie}`).toContain(sortie);
  return sortie === 'CONNECTE';
};
const ipDocker = (conteneur: string): string =>
  docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', conteneur);

/** Cgroup (v1, celui du banc) d'un pod, vu depuis son nœud : rend le chemin du dossier du pod. */
const cgroupPod = (ns: string, nom: string, controleur: string): string => {
  const uid = kubectl('-n', ns, 'get', 'pod', nom, '-o', 'jsonpath={.metadata.uid}');
  const chemin = docker(
    'exec',
    NOEUD_VOISINS,
    'sh',
    '-c',
    `find /sys/fs/cgroup/${controleur} -type d -name 'pod${uid}' | head -1`,
  );
  expect(chemin, `cgroup ${controleur} du pod ${nom} introuvable sur ${NOEUD_VOISINS}`).toContain(uid);
  return chemin;
};
const lireNoeud = (chemin: string): number => Number(docker('exec', NOEUD_VOISINS, 'cat', chemin));
const mediane = (v: number[]): number => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? NaN;
/** Travail fixe du voisin (boucle d'arithmétique) : durée en secondes, 5 mesures, médiane. */
const dureeTravail = (ns: string, pod: string): number => {
  const mesures: number[] = [];
  for (let i = 0; i < 5; i++)
    mesures.push(
      Number(
        executer(
          ns,
          pod,
          'a=$(cut -d" " -f1 /proc/uptime); i=0; while [ $i -lt 300000 ]; do i=$((i+1)); done; b=$(cut -d" " -f1 /proc/uptime); echo "$a $b" | awk \'{print $2-$1}\'',
        ),
      ),
    );
  return mediane(mesures);
};
/** Valeur d'un argument du kubelet dans la configuration de référence du banc (pod-max-pids=N → N). */
const argKubeletReference = (fichier: string, nom: string): string => {
  const c = parse(readFileSync(join(R, fichier), 'utf8')) as Record<string, string[]>;
  const a = c['kubelet-arg']?.find((x) => x.startsWith(`${nom}=`));
  expect(a, `${nom} absent de ${fichier}`).toBeTruthy();
  return (a ?? '').slice(nom.length + 1);
};

const NOEUDS = ['server-0', 'server-1', 'server-2', 'agent-0'].map((n) => `k3d-${NOM}-${n}`);

/** Importe sur chaque nœud (qui n'atteint aucun registre) l'image poussée au Zot, sous son nom PAR EMPREINTE. */
const importerSurNoeuds = (depot: string, empreinte: string): void => {
  const source = refLocale(zot, depot, 'essai');
  const nom = `${REGISTRE}/${depot}`;
  for (const n of NOEUDS) {
    if (spawnSync('docker', ['exec', n, 'crictl', 'inspecti', `${nom}@${empreinte}`]).status === 0) continue;
    const r = spawnSync(
      'bash',
      ['-c', `docker save ${source} | docker exec -i ${n} ctr -n k8s.io images import --digests -`],
      {
        encoding: 'utf8',
      },
    );
    expect(r.status, `import de ${source} sur ${n} : ${r.stderr}`).toBe(0);
    const src = docker('exec', n, 'ctr', '-n', 'k8s.io', 'images', 'ls')
      .split('\n')
      .map((l) => l.split(/\s+/))
      .find((c) => c[2] === empreinte)?.[0];
    expect(src, `${n} : aucune image importée ne porte l’empreinte ${empreinte}`).toBeTruthy();
    docker('exec', n, 'ctr', '-n', 'k8s.io', 'images', 'tag', '--force', src ?? '', `${nom}@${empreinte}`);
    docker('exec', n, 'crictl', 'inspecti', `${nom}@${empreinte}`);
  }
};
/** Pose les clés publiques du MOA (trois emplacements, lus par la politique) ; rien d'autre n'est touché. */
const poserCles = (...pem: string[]): void => {
  kubectl(
    '-n',
    'kube-system',
    'patch',
    'configmap',
    'souverain-cles-cosign',
    '--type',
    'merge',
    '-p',
    JSON.stringify({ data: { 'cle-1': pem[0] ?? '', 'cle-2': pem[1] ?? '', 'cle-3': pem[2] ?? '' } }),
  );
};
const poserRegistres = (data: Record<string, string>): void => {
  kubectl(
    '-n',
    'kube-system',
    'patch',
    'configmap',
    'souverain-registres-admis',
    '--type',
    'json',
    '-p',
    JSON.stringify([{ op: 'replace', path: '/data', value: data }]),
  );
};
const attendreAdmission = async (): Promise<void> => {
  // Le webhook est prêt quand une image non signée est refusée par une politique de Souverain.
  await vi.waitFor(
    () => {
      const r = appliquer(
        podConforme('attente-nonsigne').replace(`@${empreintePause}`, `@sha256:${'0'.repeat(64)}`),
        true,
      );
      if (r.statut === 0 || !/souverain-/.test(r.sortie)) throw new Error(`admission pas prête : ${r.sortie}`);
    },
    { timeout: 240_000, interval: 3000 },
  );
};
const attendreKyverno = (): void => {
  for (const d of ['kyverno-admission-controller', 'kyverno-background-controller', 'kyverno-reports-controller'])
    kubectl('-n', 'kyverno', 'rollout', 'status', `deployment/${d}`, '--timeout=300s');
};

beforeAll(async () => {
  execFileSync(join(R, 'infra/grappe/simulation.sh'), ['creer'], { stdio: 'ignore', timeout: 900_000 });
  // SEC-11 : Kyverno (ADR-32), images figées par empreinte, importées sur les nœuds (aucun accès Internet côté grappe).
  execFileSync(join(R, 'infra/platform/admission/simulation.sh'), ['installer'], {
    stdio: 'inherit',
    timeout: 900_000,
  });
  // Registre interne d'essai en TLS ; Kyverno ne fait confiance qu'à SON autorité (ConfigMap kyverno/souverain-ca-interne).
  zot = demarrerZotTls(ZOT_NOM, `k3d-${NOM}`);
  await attendreZotTls(zot);
  const dejaCa = kubectl(
    '-n',
    'kyverno',
    'get',
    'configmap',
    'souverain-ca-interne',
    '-o',
    'jsonpath={.data.ca\\.crt}',
  );
  if (dejaCa !== zot.ca.trim()) {
    kubectl(
      '-n',
      'kyverno',
      'patch',
      'configmap',
      'souverain-ca-interne',
      '--type',
      'merge',
      '-p',
      JSON.stringify({ data: { 'ca.crt': zot.ca } }),
    );
    // La racine est lue au premier usage : les contrôleurs repartent pour la prendre en compte.
    kubectl(
      '-n',
      'kyverno',
      'rollout',
      'restart',
      'deployment/kyverno-admission-controller',
      'deployment/kyverno-reports-controller',
    );
  }
  attendreKyverno();
  // Images d'essai : poussées au Zot, SIGNÉES par la clé A, importées sur les nœuds par empreinte.
  const pousser = async (miroir: string, depot: string): Promise<string> => {
    const d = pousserImage(zot, miroir, depot, 'essai');
    await signerImageTls(zot, depot, d, cleA.privee);
    importerSurNoeuds(depot, d);
    return d;
  };
  empreintePause = await pousser(PAUSE_MIROIR, 'pause');
  empreinteSonde = await pousser(BUSYBOX_MIROIR, 'busybox');
  expect(empreintePause).toMatch(/^sha256:[0-9a-f]{64}$/);

  const politique = readFileSync(join(R, 'infra/platform/admission/politique-locataires.yaml'), 'utf8');
  expect(appliquer(politique).statut, 'la politique d’admission n’a pas pu être appliquée').toBe(0);
  // Configuration posée par le plan de contrôle : les clés du MOA (ici éphémères) et le registre interne d'essai.
  poserCles(cleA.publique);
  poserRegistres({ 'miroir.interne': 'miroir.souverain.internal/', 'zot-essai': `${REGISTRE}/` });
  const modele = readFileSync(join(R, 'infra/platform/admission/espace-locataire.yaml'), 'utf8').replaceAll(
    '@APP@',
    APP,
  );
  expect(appliquer(modele).statut, 'l’espace du locataire n’a pas pu être créé').toBe(0);
  // APP-14 : la classe d'exécution gVisor est déclarée.
  expect(
    appliquer(readFileSync(join(R, 'infra/platform/admission/classe-gvisor.yaml'), 'utf8')).statut,
    'la classe gVisor n’a pas pu être déclarée',
  ).toBe(0);
  // Kyverno propage une politique modifiée à ses webhooks en quelques secondes : l'attente évite de prendre l'ancienne
  // politique (encore en vigueur) pour la nouvelle.
  await attente(20_000);
  await attendreAdmission();
  // Second locataire (le voisin) ; espace témoin, hors politique, qui prouve que les cibles des sondes sont joignables.
  expect(appliquer(modele.replaceAll(APP, APP2)).statut, 'le second espace n’a pas pu être créé').toBe(0);
  kubectl('create', 'namespace', NS_TEMOIN);
  // « Internet » de la simulation : un hôte hors de la grappe, sur le réseau Docker des nœuds.
  docker('rm', '-f', EXTERIEUR);
  docker('run', '-d', '--name', EXTERIEUR, '--network', `k3d-${NOM}`, BUSYBOX_MIROIR, 'sh', '-c', ECOUTEUR);
}, 1_800_000);

afterAll(() => {
  try {
    kubectl('delete', 'namespace', NS, NS2, NS_TEMOIN, '--wait=false');
  } catch {
    /* API indisponible */
  }
  try {
    docker('rm', '-f', EXTERIEUR);
    zot.arreter();
  } catch {
    /* Docker indisponible */
  }
});

describe('T2-10 — isolement et admission', () => {
  it('APP-11 et APP-13 : un pod conforme est admis dans l’espace du locataire', async () => {
    const r = appliquer(podConforme('conforme'));
    expect(r.statut, r.sortie).toBe(0);
    await expect
      .poll(() => kubectl('-n', NS, 'get', 'pod', 'conforme', '-o', 'jsonpath={.status.phase}'), {
        timeout: 120_000,
        interval: 3000,
      })
      .toBe('Running');
  }, 300_000);

  it('SEC-11 : une image désignée par son étiquette, et non par son empreinte, est refusée', () => {
    const r = appliquer(podConforme('etiquette').replace(`${IMAGE_PAUSE}@${empreintePause}`, `${IMAGE_PAUSE}:essai`));
    expect(r.statut, 'une image sans empreinte a été admise').not.toBe(0);
    expect(r.sortie).toMatch(/empreinte|digest/);
    // Une empreinte tronquée ou mal formée n'est pas une empreinte.
    for (const mauvaise of [
      `@sha256:${empreintePause.slice(7, 20)}`,
      `@sha256:${'Z'.repeat(64)}`,
      `@sha256:${empreintePause.slice(7)}0`,
    ]) {
      const m = appliquer(podConforme('mal-formee').replace(`@${empreintePause}`, mauvaise), true);
      expect(m.statut, `empreinte « ${mauvaise} » admise`).not.toBe(0);
    }
  });

  it('SEC-11 : une image d’un registre hors écosystème est refusée', () => {
    const r = appliquer(
      podConforme('hors-ecosysteme').replace(
        `${IMAGE_PAUSE}@${empreintePause}`,
        `registry.example.com/x@${empreintePause}`,
      ),
      true,
    );
    expect(r.statut, 'une image hors écosystème a été admise').not.toBe(0);
  });

  it('SEC-11 : une image SIGNÉE mais d’un dépôt hors des préfixes admis est refusée par la règle des registres ; un préfixe sans « / » ne vaut que pour son dépôt exact', async () => {
    // Le même contenu, signé, sous un autre dépôt du même Zot : la signature est valable, le dépôt n'est pas admis.
    const d = pousserImage(zot, PAUSE_MIROIR, 'autre/pause', 'essai');
    await signerImageTls(zot, 'autre/pause', d, cleA.privee);
    importerSurNoeuds('autre/pause', d);
    // Un dépôt SIGNÉ dont le nom commence comme le préfixe sans « / » ci-dessous (« pause-x »).
    const dx = pousserImage(zot, PAUSE_MIROIR, 'pause-x', 'essai');
    await signerImageTls(zot, 'pause-x', dx, cleA.privee);
    importerSurNoeuds('pause-x', dx);
    const autre = podConforme('autre-depot').replace(
      `${IMAGE_PAUSE}@${empreintePause}`,
      `${REGISTRE}/autre/pause@${d}`,
    );
    expect(appliquer(autre, true).statut, 'le dépôt est sous le préfixe admis').toBe(0);
    const precedent = JSON.parse(
      kubectl('-n', 'kube-system', 'get', 'configmap', 'souverain-registres-admis', '-o', 'json'),
    ) as {
      data: Record<string, string>;
    };
    try {
      // Préfixe SANS « / » : seul le dépôt exact « …/pause » est admis, ni « …/pause-x », ni « …/autre/pause ».
      poserRegistres({ exact: `${REGISTRE}/pause` });
      await expect.poll(() => appliquer(autre, true).statut, { timeout: 60_000, interval: 2000 }).not.toBe(0);
      const r = appliquer(autre, true);
      expect(r.sortie).toContain('écosystème');
      expect(appliquer(podConforme('exact'), true).statut, 'le dépôt exact a été refusé').toBe(0);
      const voisin = podConforme('voisin-prefixe').replace(
        `${IMAGE_PAUSE}@${empreintePause}`,
        `${IMAGE_PAUSE}-x@${dx}`,
      );
      const v = appliquer(voisin, true);
      expect(v.statut, 'un dépôt dont le nom commence comme le préfixe a été admis').not.toBe(0);
      expect(v.sortie).toContain('écosystème');
      // Aucun registre configuré : rien n'est admis (échec fermé).
      poserRegistres({});
      await expect
        .poll(() => appliquer(podConforme('aucun-registre'), true).statut, { timeout: 60_000, interval: 2000 })
        .not.toBe(0);
    } finally {
      poserRegistres(precedent.data);
    }
    await expect
      .poll(() => appliquer(podConforme('retabli'), true).statut, { timeout: 60_000, interval: 2000 })
      .toBe(0);
  }, 300_000);

  it('SEC-11 : une image NON SIGNÉE, signée par une clé inconnue, ou dont la signature désigne une autre image, est refusée', async () => {
    // Même contenu, trois dépôts : non signé, signé par une clé inconnue du MOA, signature d'une autre image.
    const cas: [string, (d: string, depot: string) => Promise<void>][] = [
      ['non-signe', async () => Promise.resolve()],
      ['cle-inconnue', (d, depot) => signerImageTls(zot, depot, d, cleInconnue.privee)],
      ['autre-image', (d, depot) => signerImageTls(zot, depot, d, cleA.privee, { chargePour: empreinteSonde })],
    ];
    for (const [quoi, signer] of cas) {
      const depot = `essai-${quoi}`;
      const d = pousserImage(zot, PAUSE_MIROIR, depot, 'essai');
      await signer(d, depot);
      importerSurNoeuds(depot, d);
      poserRegistres({ 'zot-essai': `${REGISTRE}/` });
      const r = appliquer(podConforme(quoi).replace(`${IMAGE_PAUSE}@${empreintePause}`, `${REGISTRE}/${depot}@${d}`));
      expect(r.statut, `${quoi} : image admise`).not.toBe(0);
      expect(r.sortie, quoi).toContain('souverain-signatures-images');
    }
  }, 300_000);

  it('SEC-11 : la rotation des clés — une image signée par la seconde clé configurée est admise, retirée de la configuration elle ne l’est plus ; sans aucune clé, rien n’est admis', async () => {
    const depot = 'rotation';
    const d = pousserImage(zot, PAUSE_MIROIR, depot, 'essai');
    await signerImageTls(zot, depot, d, cleB.privee);
    importerSurNoeuds(depot, d);
    const pod = podConforme('rotation').replace(`${IMAGE_PAUSE}@${empreintePause}`, `${REGISTRE}/${depot}@${d}`);
    try {
      expect(appliquer(pod, true).statut, 'signée par une clé non configurée : admise').not.toBe(0);
      poserCles(cleA.publique, cleB.publique);
      await expect.poll(() => appliquer(pod, true).statut, { timeout: 90_000, interval: 3000 }).toBe(0);
      // L'ancienne clé reste valable pendant la rotation.
      expect(appliquer(podConforme('ancienne'), true).statut, 'la clé A n’est plus acceptée').toBe(0);
      poserCles();
      await expect
        .poll(() => appliquer(podConforme('sans-cle'), true).statut, { timeout: 90_000, interval: 3000 })
        .not.toBe(0);
      expect(appliquer(pod, true).statut, 'sans clé configurée, une image a été admise').not.toBe(0);
    } finally {
      poserCles(cleA.publique);
    }
    await expect
      .poll(() => appliquer(podConforme('retabli-cles'), true).statut, { timeout: 90_000, interval: 3000 })
      .toBe(0);
  }, 400_000);

  it('SEC-11 : une signature produite par l’outil cosign LUI-MÊME (génération de clés, signature) — signée par la clé configurée : admise ; non signée, ou signée par une autre paire cosign : refusée', async () => {
    // Les autres essais écrivent la signature à la main au format cosign ; celui-ci emploie le binaire `cosign`
    // officiel (versions : voir le rapport de T2-10), avec des clés ÉPHÉMÈRES hors du dépôt, détruites à la fin.
    const cosign = process.env['SOUVERAIN_COSIGN'] ?? join(R, '.outils/bin/cosign');
    expect(existsSync(cosign), `binaire cosign introuvable (${cosign}) : essai non vérifiable`).toBe(true);
    const dossier = mkdtempSync(join(tmpdir(), 'cosign-sec11-'));
    const mdp = randomBytes(16).toString('hex');
    const cosignEnv = { ...process.env, COSIGN_PASSWORD: mdp };
    const lancer = (args: string[], cwd: string): string => {
      const r = spawnSync(cosign, args, { cwd, env: cosignEnv, encoding: 'utf8', timeout: 120_000 });
      expect(r.status, `cosign ${args.slice(0, 2).join(' ')} : ${r.stderr}`).toBe(0);
      return r.stdout;
    };
    /** Paire de clés produite par `cosign generate-key-pair` ; la publique est lue telle que cosign l'écrit (PEM). */
    const paire = (nom: string): { cle: string; publique: string } => {
      const d = join(dossier, nom);
      mkdirSync(d);
      lancer(['generate-key-pair'], d);
      return { cle: join(d, 'cosign.key'), publique: readFileSync(join(d, 'cosign.pub'), 'utf8') };
    };
    const ca = join(dossier, 'ca.crt');
    writeFileSync(ca, zot.ca);
    /** Signature par le binaire cosign : sans journal de transparence ni service public (E-19, E-28 §3). */
    const signer = (cle: string, depot: string, d: string, format: 'bundle' | 'legacy'): void => {
      lancer(
        [
          'sign',
          '--key',
          cle,
          '--yes',
          '--use-signing-config=false',
          '--tlog-upload=false',
          `--new-bundle-format=${String(format === 'bundle')}`,
          '--registry-cacert',
          ca,
          `${zot.adresse}/${depot}@${d}`,
        ],
        dossier,
      );
    };
    const imageCosign = (depot: string): { d: string; pod: (nom: string) => string } => {
      const d = pousserImage(zot, PAUSE_MIROIR, depot, 'essai');
      importerSurNoeuds(depot, d);
      return {
        d,
        pod: (nom) => podConforme(nom).replace(`${IMAGE_PAUSE}@${empreintePause}`, `${REGISTRE}/${depot}@${d}`),
      };
    };
    try {
      const moa = paire('moa');
      const autre = paire('autre');
      expect(moa.publique, 'clé publique cosign inattendue').toContain('BEGIN PUBLIC KEY');
      // Mêmes images, mêmes dépôts : seule la signature (ou son absence) diffère.
      const nonSigne = imageCosign('cosign-non-signe');
      const parAutre = imageCosign('cosign-autre-paire');
      const bundle = imageCosign('cosign-bundle');
      const legacy = imageCosign('cosign-legacy');
      signer(autre.cle, 'cosign-autre-paire', parAutre.d, 'legacy');
      signer(moa.cle, 'cosign-bundle', bundle.d, 'bundle');
      signer(moa.cle, 'cosign-legacy', legacy.d, 'legacy');
      poserRegistres({ 'zot-essai': `${REGISTRE}/` });
      // La clé publique du MOA, écrite par cosign, est la SEULE clé de la configuration.
      poserCles(moa.publique);
      const verdict = (pod: string): number | null => appliquer(pod, true).statut;
      // Le format par défaut de cosign (signature rangée comme « référent » OCI) et le format historique (étiquette .sig).
      await expect.poll(() => verdict(legacy.pod('cosign-legacy')), { timeout: 90_000, interval: 3000 }).toBe(0);
      expect(verdict(bundle.pod('cosign-bundle')), 'image signée par cosign (format bundle) : refusée à tort').toBe(0);
      const refuse = (pod: string, quoi: string): void => {
        const r = appliquer(pod, true);
        expect(r.statut, `${quoi} : image admise`).not.toBe(0);
        expect(r.sortie, quoi).toContain('souverain-signatures-images');
      };
      refuse(nonSigne.pod('cosign-non-signe'), 'image non signée');
      refuse(parAutre.pod('cosign-autre-paire'), 'image signée par une autre paire cosign');
      // La signature de l'autre paire vaut pour ELLE : si sa clé publique est configurée, l'image est admise
      // (la preuve que le refus vient de la clé et non d'un défaut de l'image ou de sa signature).
      poserCles(autre.publique);
      await expect.poll(() => verdict(parAutre.pod('cosign-autre-paire')), { timeout: 90_000, interval: 3000 }).toBe(0);
      refuse(legacy.pod('cosign-legacy'), 'image signée par la paire MOA, clé retirée de la configuration');
    } finally {
      poserCles(cleA.publique);
      rmSync(dossier, { recursive: true, force: true });
    }
    await expect
      .poll(() => appliquer(podConforme('retabli-cosign'), true).statut, { timeout: 90_000, interval: 3000 })
      .toBe(0);
  }, 600_000);

  it('APP-13 : conteneur privilégié, élévation, capacités conservées, exécution en root — tous refusés', () => {
    const fautifs: [string, string][] = [
      ['privilégié', podConforme('priv').replace('"allowPrivilegeEscalation":false', '"privileged":true')],
      ['élévation', podConforme('elev').replace('"allowPrivilegeEscalation":false', '"allowPrivilegeEscalation":true')],
      ['capacités', podConforme('cap').replace('"drop":["ALL"]', '"drop":["NET_RAW"]')],
      ['root', podConforme('root').replace('"runAsNonRoot":true', '"runAsNonRoot":false')],
    ];
    for (const [quoi, manifeste] of fautifs) {
      const r = appliquer(manifeste);
      expect(r.statut, `${quoi} a été admis`).not.toBe(0);
      // Deux rideaux refusent : la politique du plan de contrôle (message APP-13) et les standards de
      // sécurité des pods posés sur l'espace. L'essai accepte l'un ou l'autre, et exige qu'au moins un
      // refuse — retirer les deux laisserait passer la charge.
      expect(r.sortie, quoi).toMatch(/APP-13|violate.*PodSecurity|restricted/i);
    }
  });

  it('APP-13 : montage de l’hôte, réseau, processus et mémoire de l’hôte — tous refusés', () => {
    const cas: [string, string][] = [
      ['hostPath', podConforme('hp', { volumes: [{ name: 'h', hostPath: { path: '/' } }] })],
      ['hostNetwork', podConforme('hn', { hostNetwork: true })],
      ['hostPID', podConforme('hpid', { hostPID: true })],
      ['hostIPC', podConforme('hipc', { hostIPC: true })],
    ];
    for (const [quoi, manifeste] of cas) {
      const r = appliquer(manifeste);
      expect(r.statut, `${quoi} a été admis`).not.toBe(0);
      expect(r.sortie, quoi).toMatch(/APP-13|violate.*PodSecurity|restricted|hostPath/i);
    }
  });

  it('APP-11 : une charge sous le compte de service par défaut est refusée', () => {
    const r = appliquer(
      podConforme('defaut').replace(`"serviceAccountName":"app-${APP}"`, '"serviceAccountName":"default"'),
    );
    expect(r.statut, 'le compte de service par défaut a été admis').not.toBe(0);
    expect(r.sortie).toContain('APP-11');
  });

  it('APP-15 : un conteneur sans limite déclarée reçoit celles de la plage ; aucun conteneur ne tourne sans limite', () => {
    const sansLimites = podConforme('sans-limites').replace('"limits":{"cpu":"100m","memory":"64Mi"},', '');
    const r = appliquer(sansLimites);
    // La plage de limites (LimitRange) est un contrôleur de MUTATION : elle remplit les valeurs manquantes
    // avant la validation. Le pod est donc admis, mais avec des limites — ce qu'APP-15 demande. La règle de
    // la politique d'admission reste le filet si la plage venait à manquer.
    expect(r.statut, r.sortie).toBe(0);
    const limites = JSON.parse(
      kubectl('-n', NS, 'get', 'pod', 'sans-limites', '-o', 'jsonpath={.spec.containers[0].resources.limits}'),
    ) as Record<string, string>;
    expect(limites['cpu'], 'un conteneur tourne sans limite de processeur').toBeTruthy();
    expect(limites['memory'], 'un conteneur tourne sans limite de mémoire').toBeTruthy();
  });

  it('APP-15 : le quota de l’espace est posé, et une demande qui le dépasse est refusée', () => {
    const quota = JSON.parse(kubectl('-n', NS, 'get', 'resourcequota', 'quota', '-o', 'json')) as {
      spec: { hard: Record<string, string> };
    };
    expect(quota.spec.hard['limits.cpu']).toBe('4');
    expect(quota.spec.hard['pods']).toBe('20');
    // Une demande au-delà du quota de l'espace est refusée par le serveur, pas par l'application.
    const trop = podConforme('trop').replace('"cpu":"100m","memory":"64Mi"', '"cpu":"8","memory":"16Gi"');
    const r = appliquer(trop);
    expect(r.statut, 'une demande au-delà du quota a été admise').not.toBe(0);
    expect(r.sortie).toMatch(/exceeded quota|LimitRange|maximum/i);
  });

  it('APP-12 : le réseau de l’espace est fermé par défaut, dans les deux sens', () => {
    const politiques = JSON.parse(kubectl('-n', NS, 'get', 'networkpolicy', '-o', 'json')) as {
      items: { metadata: { name: string }; spec: { policyTypes: string[]; podSelector: Record<string, unknown> } }[];
    };
    const refus = politiques.items.find((p) => p.metadata.name === 'refus-par-defaut');
    expect(refus, 'la politique de refus par défaut est absente').toBeTruthy();
    // Sélecteur vide : tous les pods de l'espace, dans les deux sens.
    expect(refus?.spec.podSelector).toEqual({});
    expect([...(refus?.spec.policyTypes ?? [])].sort()).toEqual(['Egress', 'Ingress']);
    // Les seules connexions ouvertes d'office sont les pods de la même application et le DNS interne.
    const declarees = politiques.items.find((p) => p.metadata.name === 'connexions-declarees');
    const texte = JSON.stringify(declarees);
    expect(texte).toContain('kube-dns');
    expect(texte, 'aucune sortie générale ne doit être ouverte').not.toContain('0.0.0.0/0');
  });

  it('E-28 : la liste d’exceptions ne vaut que pour la plateforme, et chaque exception est complète', () => {
    const fichier = parse(readFileSync(join(R, 'infra/platform/admission/exceptions.yaml'), 'utf8')) as {
      version: number;
      exceptions: { espace?: string; compte_de_service?: string; image?: string; privilege?: string }[];
    };
    expect(fichier.version).toBe(1);
    for (const e of fichier.exceptions) {
      // E-28 §2 : chaque exception nomme l'espace, le compte de service, l'image par empreinte, le privilège.
      expect(e.espace, JSON.stringify(e)).toBeTruthy();
      expect(e.compte_de_service, JSON.stringify(e)).toBeTruthy();
      expect(e.image ?? '', JSON.stringify(e)).toContain('@sha256:');
      expect(e.privilege, JSON.stringify(e)).toBeTruthy();
      // Aucune exception ne peut viser un espace de locataire : la politique y est sans exception (E-28 §1).
      expect(e.espace?.startsWith('t-'), 'une exception vise un espace de locataire').toBe(false);
    }
  });
});

/** Politique réseau de l'essai : JSON, pour passer par `kubectl apply`. */
const politiqueReseau = (ns: string, nom: string, spec: Record<string, unknown>): string =>
  JSON.stringify({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: nom, namespace: ns },
    spec,
  });

describe('T2-10 — APP-12 : connexions réellement tentées depuis un pod du locataire', () => {
  let ext = '';
  const cibles = (): Record<string, { hote: string; port: number; donnees: boolean }> => ({
    'Internet (hôte hors grappe)': { hote: ext, port: 8080, donnees: true },
    'API de la grappe (service)': {
      hote: kubectl('-n', 'default', 'get', 'service', 'kubernetes', '-o', 'jsonpath={.spec.clusterIP}'),
      port: 443,
      donnees: false,
    },
    'API de la grappe (nœud)': { hote: ipDocker(`k3d-${NOM}-server-0`), port: 6443, donnees: false },
    'kubelet d’un nœud (gestion)': { hote: ipDocker(NOEUD_VOISINS), port: 10250, donnees: false },
  });

  it('mise en place : un pod sonde et un pod pair chez le locataire, une cible chez un autre, un témoin hors politique', async () => {
    ext = ipDocker(EXTERIEUR);
    expect(ext).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    await creerPod(podSonde(NS, APP, 'sonde', 'sleep 3600'), NS, 'sonde');
    await creerPod(podSonde(NS, APP, 'pair', ECOUTEUR), NS, 'pair');
    await creerPod(podSonde(NS2, APP2, 'cible', ECOUTEUR), NS2, 'cible');
    // Le témoin vit hors de tout espace de locataire : ni politique d'admission, ni NetworkPolicy.
    const temoin = JSON.parse(podSonde(NS_TEMOIN, APP, 'temoin', 'sleep 3600')) as { spec: Record<string, unknown> };
    delete temoin.spec['serviceAccountName'];
    await creerPod(JSON.stringify(temoin), NS_TEMOIN, 'temoin');
    // Les règles du réseau sont appliquées par le contrôleur de NetworkPolicy de k3s (kube-router) sur chaque nœud :
    // ses chaînes iptables doivent exister, sinon les politiques seraient lues sans être appliquées.
    for (const n of ['server-0', 'server-1', 'server-2', 'agent-0'])
      expect(
        Number(docker('exec', `k3d-${NOM}-${n}`, 'sh', '-c', 'iptables -S | grep -c KUBE-NWPLCY')),
        `${n} : pas de chaînes KUBE-NWPLCY, le contrôleur de NetworkPolicy n’est pas actif`,
      ).toBeGreaterThan(0);
  }, 600_000);

  it('témoin : hors de l’espace du locataire, chaque cible sondée est joignable — un refus plus bas vient donc de la politique', () => {
    for (const [nom, c] of Object.entries(cibles()))
      expect(sonder(NS_TEMOIN, 'temoin', c.hote, c.port, c.donnees), `le témoin n’atteint pas : ${nom}`).toBe(true);
  });

  it('APP-12 : ce qui est déclaré d’office fonctionne — pod de la même application, résolution de noms', () => {
    expect(
      sonder(NS, 'sonde', ipPod(NS, 'pair'), 8080, true),
      'le pod pair de la même application est injoignable',
    ).toBe(true);
    expect(
      executer(NS, 'sonde', 'nslookup kubernetes.default.svc.cluster.local >/dev/null 2>&1 && echo OK || echo KO'),
    ).toBe('OK');
  });

  it('APP-12 : sortie vers Internet, autre locataire, API de la grappe et gestion — chaque tentative échoue', async () => {
    const autre = ipPod(NS2, 'cible');
    // Plusieurs tentatives espacées : le refus doit être constant, non un instant favorable.
    for (let essai = 0; essai < 3; essai++) {
      for (const [nom, c] of Object.entries(cibles()))
        expect(sonder(NS, 'sonde', c.hote, c.port, c.donnees), `connexion aboutie vers : ${nom}`).toBe(false);
      expect(sonder(NS, 'sonde', autre, 8080, true), 'connexion aboutie vers un pod d’un autre locataire').toBe(false);
      await attente(2000);
    }
  }, 120_000);

  it('APP-12 : une connexion DÉCLARÉE par une NetworkPolicy additionnelle aboutit — et elle seule', async () => {
    const r = appliquer(
      politiqueReseau(NS, 'sortie-declaree', {
        podSelector: { matchLabels: { sonde: 'sonde' } },
        policyTypes: ['Egress'],
        egress: [{ to: [{ ipBlock: { cidr: `${ext}/32` } }], ports: [{ protocol: 'TCP', port: 8080 }] }],
      }),
    );
    expect(r.statut, r.sortie).toBe(0);
    await expect.poll(() => sonder(NS, 'sonde', ext, 8080, true), { timeout: 60_000, interval: 3000 }).toBe(true);
    // La déclaration est précise : le reste demeure fermé.
    for (const [nom, c] of Object.entries(cibles()))
      if (c.hote !== ext) expect(sonder(NS, 'sonde', c.hote, c.port, c.donnees), `ouvert à tort : ${nom}`).toBe(false);
    expect(sonder(NS, 'sonde', ipPod(NS2, 'cible'), 8080, true), 'ouvert à tort : autre locataire').toBe(false);
  }, 180_000);

  it('APP-12 : entre deux locataires, la sortie déclarée d’un côté ne suffit pas ; il faut l’entrée déclarée de l’autre', async () => {
    const autre = ipPod(NS2, 'cible');
    const sortie = appliquer(
      politiqueReseau(NS, 'vers-voisin', {
        podSelector: { matchLabels: { sonde: 'sonde' } },
        policyTypes: ['Egress'],
        egress: [
          {
            to: [
              {
                namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': NS2 } },
                podSelector: { matchLabels: { sonde: 'cible' } },
              },
            ],
            ports: [{ protocol: 'TCP', port: 8080 }],
          },
        ],
      }),
    );
    expect(sortie.statut, sortie.sortie).toBe(0);
    await attente(8000);
    for (let essai = 0; essai < 3; essai++) {
      expect(sonder(NS, 'sonde', autre, 8080, true), 'l’entrée du voisin était fermée : la connexion a abouti').toBe(
        false,
      );
      await attente(2000);
    }
    const entree = appliquer(
      politiqueReseau(NS2, 'depuis-locataire', {
        podSelector: { matchLabels: { sonde: 'cible' } },
        policyTypes: ['Ingress'],
        ingress: [
          {
            from: [
              {
                namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': NS } },
                podSelector: { matchLabels: { sonde: 'sonde' } },
              },
            ],
            ports: [{ protocol: 'TCP', port: 8080 }],
          },
        ],
      }),
    );
    expect(entree.statut, entree.sortie).toBe(0);
    await expect.poll(() => sonder(NS, 'sonde', autre, 8080, true), { timeout: 60_000, interval: 3000 }).toBe(true);
  }, 240_000);
});

describe('T2-10 — APP-15 : processus, processeur, mémoire, débit — appliqués et sans effet sur le voisin', () => {
  it('mise en place : un voisin, d’un autre locataire, sur le même nœud', async () => {
    await creerPod(
      podSonde(NS2, APP2, 'voisin', 'sleep 3600', { cpu: '1', memoire: '128Mi', noeud: NOEUD_VOISINS }),
      NS2,
      'voisin',
    );
  }, 300_000);

  it('APP-15 processus : la limite par pod de la configuration du banc est celle des nœuds, et elle arrête une bombe de processus', async () => {
    const limite = Number(argKubeletReference('lab/banc/k3s-config.yaml', 'pod-max-pids'));
    expect(Number(argKubeletReference('lab/banc/k3s-agent-config.yaml', 'pod-max-pids'))).toBe(limite);
    expect(limite).toBeGreaterThan(0);
    for (const n of ['server-0', 'server-1', 'server-2', 'agent-0']) {
      const cfg = JSON.parse(kubectl('get', '--raw', `/api/v1/nodes/k3d-${NOM}-${n}/proxy/configz`)) as {
        kubeletconfig: { podPidsLimit: number };
      };
      expect(cfg.kubeletconfig.podPidsLimit, `${n} : limite de processus par pod`).toBe(limite);
    }
    // Une bombe de processus (bornée par le noyau : le pod meurt avec son espace de noms), sur le nœud du voisin.
    await creerPod(
      podSonde(NS, APP, 'bombe', '( while :; do sleep 600 & done ) 2>&1 | tail -n1; exec sleep 3600', {
        memoire: '512Mi',
        noeud: NOEUD_VOISINS,
      }),
      NS,
      'bombe',
    );
    const cg = cgroupPod(NS, 'bombe', 'pids');
    expect(lireNoeud(`${cg}/pids.max`), 'le cgroup du pod ne porte pas la limite').toBe(limite);
    await expect
      .poll(() => lireNoeud(`${cg}/pids.current`), { timeout: 90_000, interval: 3000 })
      .toBeGreaterThan(limite * 0.9);
    expect(lireNoeud(`${cg}/pids.current`), 'la bombe a dépassé la limite').toBeLessThanOrEqual(limite);
    // Le voisin, d'un autre locataire et sur le même nœud, continue de créer ses processus.
    expect(executer(NS2, 'voisin', 'n=0; for i in $(seq 1 200); do true & n=$((n+1)); done; wait; echo $n')).toBe(
      '200',
    );
    expect(phase(NS2, 'voisin')).toBe('Running');
    expect(
      docker('exec', 'k3d-' + NOM + '-server-1', 'kubectl', 'get', 'node', NOEUD_VOISINS, '--no-headers'),
    ).toContain(' Ready');
    kubectl('-n', NS, 'delete', 'pod', 'bombe', '--now', '--wait=false');
  }, 400_000);

  it('APP-15 processeur : la limite est appliquée (quota CFS), et un pod qui sature ne ralentit pas le voisin', async () => {
    const limite = 0.5;
    const base = dureeTravail(NS2, 'voisin');
    await creerPod(
      podSonde(NS, APP, 'brule', 'while :; do :; done', { cpu: '500m', noeud: NOEUD_VOISINS }),
      NS,
      'brule',
    );
    await attente(3000);
    const cg = cgroupPod(NS, 'brule', 'cpuacct');
    const t0 = Date.now();
    const u0 = lireNoeud(`${cg}/cpuacct.usage`);
    const sous = dureeTravail(NS2, 'voisin');
    const u1 = lireNoeud(`${cg}/cpuacct.usage`);
    const coeurs = (u1 - u0) / ((Date.now() - t0) * 1e6);
    // Le pod sature réellement (il consomme près de sa limite) ET ne la dépasse pas : la limite est appliquée.
    expect(coeurs, `processeur consommé par le pod qui sature : ${coeurs.toFixed(2)} cœur`).toBeGreaterThan(
      limite * 0.7,
    );
    expect(
      coeurs,
      `la limite de ${String(limite)} cœur n’est pas appliquée : ${coeurs.toFixed(2)} consommé`,
    ).toBeLessThan(limite * 1.3);
    // Mesure sur le voisin : durée d'un travail fixe, avec et sans saturation à côté.
    expect(
      sous,
      `voisin : ${base.toFixed(2)} s au repos, ${sous.toFixed(2)} s à côté d’un pod saturé`,
    ).toBeLessThanOrEqual(base * 1.5 + 0.05);
    kubectl('-n', NS, 'delete', 'pod', 'brule', '--now', '--wait=false');
  }, 400_000);

  it('APP-15 mémoire : un pod qui dépasse sa limite est tué, le voisin n’est pas touché', async () => {
    const redemarrages = (): string =>
      kubectl('-n', NS2, 'get', 'pod', 'voisin', '-o', 'jsonpath={.status.containerStatuses[0].restartCount}');
    const avant = redemarrages();
    const r = appliquer(
      podSonde(NS, APP, 'glouton', 'x=$(head -c 200000000 /dev/zero | tr "\\0" a); echo ${#x}', {
        memoire: '32Mi',
        noeud: NOEUD_VOISINS,
      }),
    );
    expect(r.statut, r.sortie).toBe(0);
    await expect
      .poll(
        () =>
          kubectl(
            '-n',
            NS,
            'get',
            'pod',
            'glouton',
            '-o',
            'jsonpath={.status.containerStatuses[0].state.terminated.reason}',
          ),
        {
          timeout: 120_000,
          interval: 3000,
        },
      )
      .toBe('OOMKilled');
    expect(phase(NS2, 'voisin')).toBe('Running');
    expect(redemarrages()).toBe(avant);
  }, 200_000);

  it('APP-15 débit : un pod sans débit déclaré, ou au-delà du plafond, est refusé', () => {
    const sans = podSonde(NS, APP, 'sans-debit', 'sleep 1').replace('egress-bandwidth', 'egress-bandwidth-absent');
    const trop = podSonde(NS, APP, 'trop-debit', 'sleep 1', { debit: '1G' });
    const illisible = podSonde(NS, APP, 'debit-illisible', 'sleep 1', { debit: 'abc' });
    for (const [quoi, m] of [
      ['sans débit', sans],
      ['au-delà du plafond', trop],
      ['illisible', illisible],
    ] as const) {
      const r = appliquer(m);
      expect(r.statut, `${quoi} : admis`).not.toBe(0);
      expect(r.sortie, quoi).toContain('APP-15');
    }
  });

  // APP-15 débit sortant : NON VÉRIFIÉ sur le banc, et donc SANS essai ici (un essai ignoré est interdit, et un
  // essai qui échoue ne prouve rien). Mesuré à la main : 10 Mo sous `egress-bandwidth: 1M` reçus en moins d'une
  // seconde alors que le dispositif de limitation est créé ; sur un k3s jetable de même version, 3 Mo ont duré
  // 15 s. Écart non expliqué : voir infra/platform/admission/README.md (procédure de mesure à rejouer sur le
  // matériel, décision du MOA sur le mécanisme).
});

describe('T2-10 — APP-14 : règle d’admission de la classe gVisor (l’isolation elle-même N’EST PAS prouvée ici)', () => {
  // gVisor (runsc) n'est pas installé sur les nœuds simulés : seule la RÈGLE d'admission est éprouvée, par une
  // admission à blanc du serveur. Que le code s'exécute réellement isolé : non vérifié, à prouver sur le matériel.
  const etiquette = (m: string, valeur: string): string =>
    m.replace('"annotations":', `"labels":{"souverain.internal/code":"${valeur}"},"annotations":`);

  it('la classe gvisor est déclarée, avec le gestionnaire runsc', () => {
    expect(kubectl('get', 'runtimeclass', 'gvisor', '-o', 'jsonpath={.handler}')).toBe('runsc');
  });

  it('un pod de code non vérifié sans classe gvisor est refusé — sans classe, ou sous une autre classe existante', () => {
    const autres = kubectl('get', 'runtimeclass', '-o', 'jsonpath={.items[*].metadata.name}')
      .split(' ')
      .filter((c) => c !== '' && c !== 'gvisor');
    expect(autres.length, 'aucune autre classe d’exécution pour le cas « mauvaise classe »').toBeGreaterThan(0);
    const cas: [string, string][] = [
      ['sans classe', etiquette(podConforme('nv-sans'), 'non-verifie')],
      ['autre classe', etiquette(podConforme('nv-autre', { runtimeClassName: autres[0] }), 'non-verifie')],
    ];
    for (const [quoi, m] of cas) {
      const r = appliquer(m, true);
      expect(r.statut, `${quoi} : admis`).not.toBe(0);
      expect(r.sortie, quoi).toContain('APP-14');
    }
  });

  it('le même pod sous la classe gvisor est admis ; un pod d’une autre sorte n’est pas gêné par la règle', () => {
    const gv = appliquer(etiquette(podConforme('nv-gvisor', { runtimeClassName: 'gvisor' }), 'non-verifie'), true);
    expect(gv.statut, gv.sortie).toBe(0);
    const verifie = appliquer(etiquette(podConforme('verifie'), 'verifie'), true);
    expect(verifie.statut, verifie.sortie).toBe(0);
  });
});

/** Exécute kubectl EN TANT QUE le compte de service de l'application (usurpation d'identité depuis l'administrateur du banc). */
const commeLocataire = (args: string[], entree?: string): { statut: number | null; sortie: string } => {
  const r = spawnSync(
    'docker',
    ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', `--as=system:serviceaccount:${NS}:app-${APP}`, ...args],
    { input: entree ?? '', encoding: 'utf8' },
  );
  return { statut: r.status, sortie: `${r.stdout}${r.stderr}` };
};

describe('T2-10 — SEC-11 : échec fermé, plateforme épargnée, politique hors de portée d’un locataire, sans Internet', () => {
  it('SEC-11 : les webhooks de Kyverno qui touchent les pods sont en échec FERMÉ et ne couvrent que les espaces de locataires (jamais kyverno ni kube-system)', () => {
    interface Webhook {
      name: string;
      failurePolicy: string;
      rules: { resources: string[] }[];
      namespaceSelector?: { matchExpressions?: { key: string; operator: string; values?: string[] }[] };
    }
    const webhooks = ['validatingwebhookconfiguration', 'mutatingwebhookconfiguration'].flatMap((genre) =>
      (JSON.parse(kubectl('get', genre, '-o', 'json')) as { items: { webhooks?: Webhook[] }[] }).items.flatMap(
        (c) => c.webhooks ?? [],
      ),
    );
    const visant = webhooks.filter(
      (w) => /^(ivpol|vpol)\./.test(w.name) && w.rules.some((r) => r.resources.includes('pods')),
    );
    // Une ValidatingPolicy et une ImageValidatingPolicy : un webhook chacune, sur les pods.
    expect(visant.map((w) => w.name).filter((n) => n.includes('souverain-'))).toHaveLength(2);
    for (const w of visant) {
      expect(w.failurePolicy, `${w.name} : échec ouvert`).toBe('Fail');
      const exprs = w.namespaceSelector?.matchExpressions ?? [];
      expect(exprs.some((e) => e.key === 'souverain.internal/locataire' && e.operator === 'In')).toBe(true);
      const exclus = exprs.filter((e) => e.operator === 'NotIn').flatMap((e) => e.values ?? []);
      expect(exclus).toEqual(expect.arrayContaining(['kyverno', 'kube-system']));
    }
    // Les images de Kyverno sont celles de versions.lock, par empreinte (SEC-11).
    const images = kubectl('-n', 'kyverno', 'get', 'deployment', '-o', 'jsonpath={..image}')
      .split(/\s+/)
      .filter(Boolean);
    expect(images.length).toBeGreaterThanOrEqual(4);
    for (const i of images) expect(i, 'image de Kyverno sans empreinte').toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it('SEC-11 : Kyverno injoignable → un pod de locataire est REFUSÉ (échec fermé) sans bloquer kube-system ni un espace ordinaire', async () => {
    const pod = (ns: string, nom: string): string =>
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: { name: nom, namespace: ns },
        spec: {
          terminationGracePeriodSeconds: 0,
          containers: [{ name: 'c', image: `${IMAGE_PAUSE}@${empreintePause}`, imagePullPolicy: 'Never' }],
        },
      });
    // Constat (non reproduit par un essai) : un arrêt PROPRE de tous les réplicas (scale 0) fait retirer ses webhooks par
    // Kyverno lui-même, ce qui ouvre l'admission ; seul un webhook qui reste enregistré mais injoignable échoue fermé.
    // L'essai coupe donc la joignabilité du webhook (service sans point d'accès), les webhooks restant enregistrés.
    const retrait = [{ op: 'remove', path: '/spec/selector/souverain.internal~1essai-injoignable' }];
    try {
      kubectl(
        '-n',
        'kyverno',
        'patch',
        'service',
        'kyverno-svc',
        '--type',
        'merge',
        '-p',
        JSON.stringify({ spec: { selector: { 'souverain.internal/essai-injoignable': '1' } } }),
      );
      // Aucun point d'accès : le webhook est enregistré mais injoignable.
      await expect
        .poll(
          () =>
            kubectl(
              '-n',
              'kyverno',
              'get',
              'endpointslices',
              '-l',
              'kubernetes.io/service-name=kyverno-svc',
              '-o',
              'jsonpath={.items[*].endpoints[*].addresses}',
            ),
          {
            timeout: 60_000,
            interval: 2000,
          },
        )
        .toBe('');
      // Les réplicas sont tués net (sans arrêt propre : Kyverno ne retire alors pas ses webhooks) pour couper aussi les
      // connexions déjà ouvertes par l'API ; leurs remplaçants ne reçoivent aucun trafic (service sans point d'accès).
      kubectl(
        '-n',
        'kyverno',
        'delete',
        'pods',
        '-l',
        'app.kubernetes.io/component=admission-controller',
        '--grace-period=0',
        '--force',
        '--wait=false',
      );
      // Le pod CONFORME (signé, donc admis par Kyverno quand il répond) du locataire est refusé : sans Kyverno, aucune
      // vérification de signature n'est possible. Une connexion déjà ouverte par l'API vers un ancien réplica peut survivre
      // un moment : on attend le premier refus, qui doit venir de l'appel du webhook et non d'une règle.
      await expect
        .poll(() => appliquer(podConforme('sans-kyverno'), true).statut, { timeout: 180_000, interval: 3000 })
        .not.toBe(0);
      const refus = appliquer(podConforme('sans-kyverno'));
      expect(refus.statut, 'pod admis alors que Kyverno est injoignable').not.toBe(0);
      expect(refus.sortie).toMatch(/failed calling webhook|no endpoints/i);
      // La plateforme n'est PAS bloquée : kube-system et un espace ordinaire créent leurs pods.
      const nom = `${APP}-sys`;
      for (const [ns, n] of [
        ['kube-system', nom],
        [NS_TEMOIN, nom],
      ] as const) {
        const ok = appliquer(pod(ns, n));
        expect(ok.statut, `${ns} bloqué par l’arrêt de Kyverno : ${ok.sortie}`).toBe(0);
        kubectl('-n', ns, 'delete', 'pod', n, '--now', '--wait=false');
      }
    } finally {
      kubectl('-n', 'kyverno', 'patch', 'service', 'kyverno-svc', '--type', 'json', '-p', JSON.stringify(retrait));
    }
    attendreKyverno();
    await attendreAdmission();
    await expect
      .poll(() => appliquer(podConforme('apres-retour'), true).statut, { timeout: 120_000, interval: 3000 })
      .toBe(0);
  }, 600_000);

  it('SEC-11 : sans accès Internet (nœuds sans route vers l’extérieur), Kyverno redémarré refuse l’image non signée et admet la signée', async () => {
    for (const n of NOEUDS) {
      const r = spawnSync(
        'docker',
        [
          'exec',
          n,
          'sh',
          '-c',
          'wget -q -T 4 -O /dev/null http://1.1.1.1/ || wget -q -T 4 -O /dev/null https://ghcr.io/ ; echo $?',
        ],
        {
          encoding: 'utf8',
        },
      );
      expect(
        r.stdout.trim().split('\n').pop(),
        `${n} atteint Internet : l’essai « sans Internet » ne prouverait rien`,
      ).not.toBe('0');
    }
    kubectl('-n', 'kyverno', 'rollout', 'restart', 'deployment/kyverno-admission-controller');
    attendreKyverno();
    await attendreAdmission();
    expect(appliquer(podConforme('apres-redemarrage'), true).statut).toBe(0);
    const nonSigne = appliquer(
      podConforme('apres-redemarrage-ns').replace(`@${empreintePause}`, `@sha256:${'1'.repeat(64)}`),
      true,
    );
    expect(nonSigne.statut).not.toBe(0);
  }, 600_000);

  it('SEC-11 : un locataire, même administrateur de son espace, ne peut modifier ni retirer la politique, ses clés, ses registres, le webhook, ni créer d’exception', () => {
    kubectl(
      '-n',
      NS,
      'create',
      'rolebinding',
      'admin-essai',
      '--clusterrole=admin',
      `--serviceaccount=${NS}:app-${APP}`,
    );
    try {
      // Le rôle « admin » est bien le plus large d'un espace : il peut créer un pod…
      expect(commeLocataire(['auth', 'can-i', 'create', 'pods', '-n', NS]).sortie.trim()).toBe('yes');
      const interdits: [string, string[], string?][] = [
        [
          'modifier la politique',
          [
            'patch',
            'validatingpolicy',
            'souverain-charges-locataires',
            '--type=merge',
            '-p',
            '{"spec":{"validationActions":["Audit"]}}',
          ],
        ],
        [
          'supprimer la vérification des signatures',
          ['delete', 'imagevalidatingpolicy', 'souverain-signatures-images'],
        ],
        [
          'poser sa clé de signature',
          [
            '-n',
            'kube-system',
            'patch',
            'configmap',
            'souverain-cles-cosign',
            '--type=merge',
            '-p',
            '{"data":{"cles":"x"}}',
          ],
        ],
        [
          'ajouter un registre',
          [
            '-n',
            'kube-system',
            'patch',
            'configmap',
            'souverain-registres-admis',
            '--type=merge',
            '-p',
            '{"data":{"x":"docker.io/"}}',
          ],
        ],
        [
          'retirer l’étiquette de son espace',
          ['label', 'namespace', NS, 'souverain.internal/locataire-', '--overwrite'],
        ],
        [
          'modifier le webhook',
          [
            'patch',
            'validatingwebhookconfiguration',
            'kyverno-resource-validating-webhook-cfg',
            '--type=json',
            '-p',
            '[{"op":"replace","path":"/webhooks/0/failurePolicy","value":"Ignore"}]',
          ],
        ],
        ['arrêter Kyverno', ['-n', 'kyverno', 'scale', 'deployment/kyverno-admission-controller', '--replicas=0']],
        [
          'changer l’autorité de confiance du registre',
          [
            '-n',
            'kyverno',
            'patch',
            'configmap',
            'souverain-ca-interne',
            '--type=merge',
            '-p',
            '{"data":{"ca.crt":"x"}}',
          ],
        ],
      ];
      for (const [quoi, args] of interdits) {
        const r = commeLocataire(args);
        expect(r.statut, `le locataire a pu ${quoi} : ${r.sortie}`).not.toBe(0);
        expect(r.sortie, quoi).toMatch(/forbidden/i);
      }
      // Ni exception de politique, ni politique d'espace (qui lui donneraient une porte de sortie).
      const exception = JSON.stringify({
        apiVersion: 'policies.kyverno.io/v1',
        kind: 'PolicyException',
        metadata: { name: 'echappatoire', namespace: NS },
        spec: { policyRefs: [{ name: 'souverain-charges-locataires', kind: 'ValidatingPolicy' }] },
      });
      const e = commeLocataire(['apply', '-f', '-'], exception);
      expect(e.statut, `exception de politique créée : ${e.sortie}`).not.toBe(0);
      expect(e.sortie).toMatch(/forbidden/i);
      const locale = JSON.stringify({
        apiVersion: 'policies.kyverno.io/v1',
        kind: 'NamespacedValidatingPolicy',
        metadata: { name: 'locale', namespace: NS },
        spec: { validationActions: ['Audit'], validations: [{ expression: 'true' }] },
      });
      const l = commeLocataire(['apply', '-f', '-'], locale);
      expect(l.statut, `politique d'espace créée : ${l.sortie}`).not.toBe(0);
      expect(l.sortie).toMatch(/forbidden/i);
    } finally {
      kubectl('-n', NS, 'delete', 'rolebinding', 'admin-essai');
    }
    // La politique est restée telle quelle.
    expect(
      kubectl('get', 'validatingpolicy', 'souverain-charges-locataires', '-o', 'jsonpath={.spec.validationActions[0]}'),
    ).toBe('Deny');
    expect(
      kubectl('get', 'imagevalidatingpolicy', 'souverain-signatures-images', '-o', 'jsonpath={.spec.failurePolicy}'),
    ).toBe('Fail');
  });
});
