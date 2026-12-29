/**
 * T5-01 — APP-12 et SVC-11 sur la grappe d'essai partagée : le réseau fermé de l'espace d'une application (modèle
 * infra/platform/admission/espace-locataire.yaml, politiques réelles) n'ouvre, avec les objets que produit le
 * réconciliateur du proxy, QUE le port du proxy attribué à l'application ; et le proxy n'accepte ce port que depuis
 * l'espace de cette application. Connexions réellement tentées (refusées, puis une seule aboutit). NON VÉRIFIÉ ici :
 * Squid lui-même dans la grappe (voir tests/integration/proxy-sortie-reseau.test.ts) et l'Internet réel.
 * À lancer SOUS `flock /tmp/grappe.lock` ; ressources préfixées « h33 », retirées à la fin ; la grappe n'est jamais
 * détruite, arrêtée ni recréée. Images : busybox déjà présent sur les nœuds (aucun tirage).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as attente } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ETIQUETTE_APPLICATION } from '@souverainnet/contracts';
import { objetsEspace } from '../../apps/api/src/domaine/deploiement.js';
import { objetsReseauSortie, type EmplacementProxy } from '../../apps/api/src/domaine/proxy-sortie.js';
import type { RegleEffective } from '../../apps/api/src/domaine/sorties.js';

const NOM = process.env['SOUVERAIN_GRAPPE'] ?? 'souverain-grappe-essai';
const APP = 'h33app';
const NS = `t-${APP}`;
const NS_PROXY = 'h33-proxy';
const NS_VOISIN = 'h33-voisin';
const PORT_APP = 3201;
const PORT_AUTRE = 3999;
const IMAGE = 'docker.io/library/busybox:1.37.0';
const NOEUD = `k3d-${NOM}-server-1`;
const NOEUD_2 = `k3d-${NOM}-server-2`;
const EMPLACEMENT: EmplacementProxy = {
  espace: NS_PROXY,
  pods: { 'app.kubernetes.io/name': 'proxy-sortie' },
  service: 'proxy-sortie',
};
const REGLE: RegleEffective = {
  regleId: 'r1',
  applicationId: 'a1',
  identifiant: APP,
  portProxy: PORT_APP,
  hote: 'api.paiement.test',
  port: 443,
  requetesHeure: 0,
  octetsJour: 0,
  quotaRequetesHeure: 100,
  quotaOctetsJour: 100_000,
};

const kubectl = (...a: string[]): string =>
  execFileSync('docker', ['exec', NOEUD, 'kubectl', ...a], { encoding: 'utf8', timeout: 90_000 }).trim();
const appliquer = (manifeste: unknown): void => {
  const r = spawnSync('docker', ['exec', '-i', NOEUD, 'kubectl', 'apply', '-f', '-'], {
    input: JSON.stringify(manifeste),
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`kubectl apply : ${r.stderr}`);
};
const pod = (ns: string, nom: string, noeud: string, labels: Record<string, string>, commande: string) => ({
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: { name: nom, namespace: ns, labels },
  spec: {
    nodeName: noeud,
    terminationGracePeriodSeconds: 0,
    containers: [{ name: 'c', image: IMAGE, imagePullPolicy: 'IfNotPresent', command: ['sh', '-c', commande] }],
  },
});
const ip = (ns: string, nom: string): string => kubectl('get', 'pod', '-n', ns, nom, '-o', 'jsonpath={.status.podIP}');
/** Connexion HTTP réellement tentée depuis un pod ; vrai si elle aboutit. */
const joint = (ns: string, depuis: string, hote: string, port: number): boolean =>
  spawnSync(
    'docker',
    [
      'exec',
      NOEUD,
      'kubectl',
      'exec',
      '-n',
      ns,
      depuis,
      '--',
      'wget',
      '-q',
      '-T',
      '3',
      '-O',
      '/dev/null',
      `http://${hote}:${String(port)}/`,
    ],
    { encoding: 'utf8', timeout: 30_000 },
  ).status === 0;

let ipProxy = '';
let ipVoisin = '';
const jeu = (): unknown[] => objetsReseauSortie([REGLE], EMPLACEMENT);
const attendre = async (cond: () => boolean, ms = 60_000): Promise<void> => {
  for (const fin = Date.now() + ms; Date.now() < fin;) {
    if (cond()) return;
    await attente(2000);
  }
  throw new Error('condition non atteinte dans le délai');
};

beforeAll(async () => {
  expect(
    kubectl('get', 'nodes', '--no-headers')
      .split('\n')
      .filter((l) => l.includes(' Ready ')).length,
  ).toBeGreaterThanOrEqual(2);
  for (const ns of [NS, NS_PROXY, NS_VOISIN]) kubectl('create', 'namespace', ns);
  // Les deux politiques RÉELLES du modèle d'espace (refus par défaut, connexions déclarées) ; l'espace d'essai n'est
  // pas soumis à la politique d'admission des locataires (aucune étiquette), l'image d'essai est celle des nœuds.
  const modele = readFileSync(new URL('../../infra/platform/admission/espace-locataire.yaml', import.meta.url), 'utf8');
  for (const o of objetsEspace(modele, APP)) if (o.kind === 'NetworkPolicy') appliquer(o);
  appliquer(pod(NS, 'client', NOEUD, { [ETIQUETTE_APPLICATION]: APP }, 'sleep 3600'));
  appliquer(pod(NS_VOISIN, 'client', NOEUD_2, { role: 'voisin' }, 'sleep 3600'));
  appliquer(pod(NS_VOISIN, 'cible', NOEUD_2, { role: 'cible' }, 'echo ok > /tmp/index.html; httpd -f -p 8080 -h /tmp'));
  appliquer(
    pod(
      NS_PROXY,
      'proxy',
      NOEUD,
      { 'app.kubernetes.io/name': 'proxy-sortie' },
      `echo ok > /tmp/index.html; httpd -p ${String(PORT_APP)} -h /tmp; httpd -f -p ${String(PORT_AUTRE)} -h /tmp`,
    ),
  );
  for (const [ns, p] of [
    [NS, 'client'],
    [NS_VOISIN, 'client'],
    [NS_VOISIN, 'cible'],
    [NS_PROXY, 'proxy'],
  ] as const)
    kubectl('wait', '--for=condition=Ready', `pod/${p}`, '-n', ns, '--timeout=90s');
  ipProxy = ip(NS_PROXY, 'proxy');
  ipVoisin = ip(NS_VOISIN, 'cible');
}, 300_000);

afterAll(() => {
  for (const ns of [NS, NS_PROXY, NS_VOISIN])
    spawnSync('docker', ['exec', NOEUD, 'kubectl', 'delete', 'namespace', ns, '--wait=false'], { encoding: 'utf8' });
});

describe('APP-12, SVC-11 — l’application n’atteint le proxy que par le port attribué, et le proxy ne l’accepte que d’elle', () => {
  it('APP-12 : sans déclaration approuvée, le pod de l’application ne sort nulle part (proxy, voisin, API de la grappe, Internet)', async () => {
    await attente(8000);
    for (let essai = 0; essai < 3; essai++) {
      expect(joint(NS, 'client', ipProxy, PORT_APP), 'le proxy était joignable sans déclaration').toBe(false);
      expect(joint(NS, 'client', ipProxy, PORT_AUTRE)).toBe(false);
      expect(joint(NS, 'client', ipVoisin, 8080), 'un autre espace était joignable').toBe(false);
      expect(joint(NS, 'client', '10.43.0.1', 443), 'l’API de la grappe était joignable').toBe(false);
      expect(joint(NS, 'client', '1.1.1.1', 80), 'Internet était joignable').toBe(false);
      await attente(2000);
    }
  }, 180_000);

  it('SVC-11 : avec la règle approuvée, la sortie aboutit vers le port du proxy attribué ET vers rien d’autre', async () => {
    for (const o of jeu()) appliquer(o);
    await attendre(() => joint(NS, 'client', ipProxy, PORT_APP));
    expect(joint(NS, 'client', ipProxy, PORT_APP)).toBe(true);
    expect(joint(NS, 'client', ipProxy, PORT_AUTRE), 'un autre port du proxy est resté ouvert').toBe(false);
    expect(joint(NS, 'client', ipVoisin, 8080), 'un autre espace est devenu joignable').toBe(false);
    expect(joint(NS, 'client', '10.43.0.1', 443), 'l’API de la grappe est devenue joignable').toBe(false);
    expect(joint(NS, 'client', '1.1.1.1', 80), 'Internet est devenu joignable').toBe(false);
    const cm = JSON.parse(kubectl('get', 'configmap', 'proxy-sortie', '-n', NS, '-o', 'json')) as {
      data: Record<string, string>;
    };
    expect(cm.data['HTTPS_PROXY']).toBe(`http://proxy-sortie.${NS_PROXY}.svc.cluster.local:${String(PORT_APP)}`);
  }, 180_000);

  it('SVC-11 : le port de l’application n’est accepté par le proxy que depuis l’espace de CETTE application', async () => {
    for (let essai = 0; essai < 3; essai++) {
      expect(joint(NS_VOISIN, 'client', ipProxy, PORT_APP), 'un voisin a atteint le port d’une autre application').toBe(
        false,
      );
      await attente(2000);
    }
    expect(joint(NS, 'client', ipProxy, PORT_APP)).toBe(true);
  }, 120_000);

  it('SVC-11 : sortie fermée (politiques retirées par le réconciliateur) → le pod ne joint de nouveau plus rien', async () => {
    kubectl('delete', 'networkpolicy', 'sortie-proxy', '-n', NS);
    kubectl('delete', 'networkpolicy', `entree-${APP}`, '-n', NS_PROXY);
    await attendre(() => !joint(NS, 'client', ipProxy, PORT_APP));
    expect(joint(NS, 'client', ipProxy, PORT_APP)).toBe(false);
  }, 120_000);
});
