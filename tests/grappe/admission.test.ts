/**
 * T2-10 — isolement et admission d'une application, sur la grappe simulée.
 * APP-11 : un espace par application, compte de service propre. APP-12 : réseau fermé par défaut, PROUVÉ par des
 * connexions réellement tentées (refusées, et une déclarée qui aboutit). APP-13 : profil restreint. APP-14 : règle
 * d'admission de la classe gVisor (l'isolation elle-même n'est pas prouvée ici). APP-15 : limites et quotas,
 * processus, processeur, mémoire et débit mesurés, et une application qui sature ne dégrade pas son voisin.
 * SEC-11 (E-28) : image par empreinte, registre de l'écosystème, ni privilège ni montage de l'hôte — refusés dans
 * un espace de locataire.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as attente } from 'node:timers/promises';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const NOM = 'souverain-grappe-essai';
/** Image admise dans la simulation : celle du bac à sable, présente sur les nœuds et figée par empreinte. */
const IMAGE_PAUSE = 'docker.io/rancher/mirrored-pause';
let empreintePause = '';
/** Image d'essai à interpréteur et `nc` (sondes réseau, charges de saturation) : importée sur les nœuds par simulation.sh. */
const IMAGE_SONDE = 'docker.io/library/busybox';
let empreinteSonde = '';
const APP = `e${randomBytes(3).toString('hex')}`;
const NS = `t-${APP}`;
/** Second locataire (voisin) et espace témoin, hors politique, qui prouve que les cibles sondées sont joignables. */
const APP2 = `e${randomBytes(3).toString('hex')}`;
const NS2 = `t-${APP2}`;
const NS_TEMOIN = `temoin-${APP}`;
const EXTERIEUR = `souverain-ext-${APP}`;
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

/** Empreinte d'une image présente sur TOUS les nœuds ; le nom par empreinte y est créé (les nœuds n'atteignent aucun registre). */
const releverEmpreinte = (noeuds: string[], ref: string, tag: string): string => {
  const e = noeuds.map(
    (n) =>
      docker('exec', n, 'ctr', '-n', 'k8s.io', 'images', 'ls', `name==${ref}:${tag}`)
        .split('\n')
        .slice(1)
        .map((l) => l.split(/\s+/)[2] ?? '')
        .find((d) => d.startsWith('sha256:')) ?? '',
  );
  expect(new Set(e).size, `les nœuds ne portent pas la même empreinte pour ${ref}`).toBe(1);
  const d = e[0] ?? '';
  expect(d).toMatch(/^sha256:[0-9a-f]{64}$/);
  for (const n of noeuds) {
    docker('exec', n, 'ctr', '-n', 'k8s.io', 'images', 'tag', '--force', `${ref}:${tag}`, `${ref}@${d}`);
    docker('exec', n, 'crictl', 'inspecti', `${ref}@${d}`);
  }
  return d;
};

beforeAll(() => {
  execFileSync(join(R, 'infra/grappe/simulation.sh'), ['creer'], { stdio: 'ignore', timeout: 900_000 });
  // L'empreinte de l'image du bac à sable est relevée SUR LES NŒUDS : c'est elle que l'admission exigera.
  // Et le nom par empreinte y est créé, sinon le nœud, qui n'atteint aucun registre, tenterait un
  // téléchargement (même constat que pour CloudNativePG, CLU-18).
  const noeuds = ['server-0', 'server-1', 'server-2', 'agent-0'].map((n) => `k3d-${NOM}-${n}`);
  const empreintes = noeuds.map(
    (n) =>
      docker('exec', n, 'ctr', '-n', 'k8s.io', 'images', 'ls', `name==${IMAGE_PAUSE}:3.10.2`)
        .split('\n')
        .slice(1)
        .map((l) => l.split(/\s+/)[2] ?? '')
        .find((d) => d.startsWith('sha256:')) ?? '',
  );
  expect(new Set(empreintes).size, 'les nœuds ne portent pas la même empreinte').toBe(1);
  empreintePause = empreintes[0] ?? '';
  expect(empreintePause).toMatch(/^sha256:[0-9a-f]{64}$/);
  for (const n of noeuds) {
    docker(
      'exec',
      n,
      'ctr',
      '-n',
      'k8s.io',
      'images',
      'tag',
      '--force',
      `${IMAGE_PAUSE}:3.10.2`,
      `${IMAGE_PAUSE}@${empreintePause}`,
    );
    docker('exec', n, 'crictl', 'inspecti', `${IMAGE_PAUSE}@${empreintePause}`);
  }

  const politique = readFileSync(join(R, 'infra/platform/admission/politique-locataires.yaml'), 'utf8');
  expect(appliquer(politique).statut, 'la politique d’admission n’a pas pu être appliquée').toBe(0);
  const modele = readFileSync(join(R, 'infra/platform/admission/espace-locataire.yaml'), 'utf8').replaceAll(
    '@APP@',
    APP,
  );
  expect(appliquer(modele).statut, 'l’espace du locataire n’a pas pu être créé').toBe(0);
  // Le registre admis déclare le préfixe de l'image de bac à sable : sans lui, rien ne serait admis.
  kubectl(
    '-n',
    'kube-system',
    'patch',
    'configmap',
    'souverain-registres-admis',
    '--type',
    'merge',
    '-p',
    `{"data":{"bac-a-sable":"${IMAGE_PAUSE}","sonde":"${IMAGE_SONDE}"}}`,
  );
  // APP-14 : la classe d'exécution gVisor est déclarée.
  expect(
    appliquer(readFileSync(join(R, 'infra/platform/admission/classe-gvisor.yaml'), 'utf8')).statut,
    'la classe gVisor n’a pas pu être déclarée',
  ).toBe(0);
  empreinteSonde = releverEmpreinte(noeuds, IMAGE_SONDE, '1.37.0');
  // Second locataire (le voisin) ; espace témoin, hors politique (aucune NetworkPolicy), qui joue le rôle de
  // « réseau ouvert » pour prouver que les cibles des sondes sont joignables quand rien ne les ferme.
  expect(appliquer(modele.replaceAll(APP, APP2)).statut, 'le second espace n’a pas pu être créé').toBe(0);
  kubectl('create', 'namespace', NS_TEMOIN);
  // « Internet » de la simulation : un hôte hors de la grappe, sur le réseau Docker des nœuds (les nœuds n'ont
  // pas d'accès Internet dans ce banc ; un hôte extérieur joignable est ce qui rend la sonde significative).
  docker('rm', '-f', EXTERIEUR);
  docker('run', '-d', '--name', EXTERIEUR, '--network', `k3d-${NOM}`, `${IMAGE_SONDE}:1.37.0`, 'sh', '-c', ECOUTEUR);
}, 1_200_000);

afterAll(() => {
  try {
    kubectl('delete', 'namespace', NS, NS2, NS_TEMOIN, '--wait=false');
  } catch {
    /* API indisponible */
  }
  try {
    docker('rm', '-f', EXTERIEUR);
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
    const r = appliquer(podConforme('etiquette').replace(`${IMAGE_PAUSE}@${empreintePause}`, `${IMAGE_PAUSE}:3.10.2`));
    expect(r.statut, 'une image sans empreinte a été admise').not.toBe(0);
    expect(r.sortie).toContain('empreinte');
  });

  it('SEC-11 : une image d’un registre hors écosystème est refusée', () => {
    const r = appliquer(
      podConforme('hors-ecosysteme').replace(
        `${IMAGE_PAUSE}@${empreintePause}`,
        `registry.example.com/x@${empreintePause}`,
      ),
    );
    expect(r.statut, 'une image hors écosystème a été admise').not.toBe(0);
    expect(r.sortie).toContain('écosystème');
  });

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
