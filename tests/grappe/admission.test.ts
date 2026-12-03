/**
 * T2-10 — isolement et admission d'une application, sur la grappe simulée.
 * APP-11 : un espace par application, compte de service propre. APP-12 : réseau fermé par défaut.
 * APP-13 : profil restreint. APP-15 : limites et quotas. SEC-11 (E-28) : image par empreinte, registre de
 * l'écosystème, ni privilège ni montage de l'hôte — refusés dans un espace de locataire.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const NOM = 'souverain-grappe-essai';
/** Image admise dans la simulation : celle du bac à sable, présente sur les nœuds et figée par empreinte. */
const IMAGE_PAUSE = 'docker.io/rancher/mirrored-pause';
let empreintePause = '';
const APP = `e${randomBytes(3).toString('hex')}`;
const NS = `t-${APP}`;

const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
const kubectl = (...a: string[]): string => docker('exec', `k3d-${NOM}-server-1`, 'kubectl', ...a);
/** Applique un manifeste et rend le résultat, sans jeter : les refus sont le sujet de l'essai. */
const appliquer = (manifeste: string): { statut: number | null; sortie: string } => {
  const r = spawnSync('docker', ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', 'apply', '-f', '-'], {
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
    metadata: { name: nom, namespace: NS },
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
    `{"data":{"bac-a-sable":"${IMAGE_PAUSE}"}}`,
  );
}, 1_200_000);

afterAll(() => {
  try {
    kubectl('delete', 'namespace', NS, '--wait=false');
  } catch {
    /* API indisponible */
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
