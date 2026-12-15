// Configuration k3s de la simulation DÉRIVÉE de la configuration de référence (lab/banc/k3s-config.yaml), avec
// les seuls écarts propres à Docker, listés ici (T1-05). Usage : node config-simulation.mjs <sortie>.
/* global process, URL */
import { readFileSync, writeFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';

const racine = new URL('../../', import.meta.url).pathname;
const ref = parse(readFileSync(`${racine}lab/banc/k3s-config.yaml`, 'utf8'));
// Noyau d'essai en cgroup v1, et disque des nœuds = disque partagé de l'hôte de développement (déjà occupé au-delà
// des seuils du kubelet) : sans ces deux derniers réglages, le ramasse-miettes d'images supprime les images
// pré-chargées (bac à sable « pause » compris, que les nœuds ne peuvent pas télécharger) et aucun pod ne démarre
// (constat du 2026-12-06). Éviction sur la mémoire seulement. Jamais en production (lab/banc garde les défauts).
const KUBELET_SIMULATION = [
  'fail-cgroupv1=false',
  'image-gc-high-threshold=100',
  'image-gc-low-threshold=99',
  'eviction-hard=memory.available<100Mi',
];
export const ECARTS = {
  // k3d fournit le jeton de grappe ; en production il reste dans /etc/rancher/k3s/token (E-20).
  'token-file': undefined,
  // Adresse virtuelle de l'API de la simulation (réseau Docker 172.28.0.0/16) au lieu de celle du banc.
  'tls-san': [process.env['SOUVERAIN_VIP'] ?? '172.28.0.250'],
  // wireguard-native exige le module noyau, absent d'un conteneur.
  'flannel-backend': 'vxlan',
  // Le réseau Docker d'essai n'a pas d'IPv6 : simple pile IPv4, mêmes plages.
  'cluster-cidr': String(ref['cluster-cidr']).split(',')[0],
  'service-cidr': String(ref['service-cidr']).split(',')[0],
  'kube-controller-manager-arg': ref['kube-controller-manager-arg'].filter(
    (a) => !a.startsWith('node-cidr-mask-size-ipv6'),
  ),
  // Noyau d'essai en cgroup v1 (jamais en production).
  'kubelet-arg': [...ref['kubelet-arg'], ...KUBELET_SIMULATION],
};
const sim = Object.fromEntries(Object.entries({ ...ref, ...ECARTS }).filter(([, v]) => v !== undefined));
if (process.argv[2] !== undefined) writeFileSync(process.argv[2], stringify(sim));

// Agents : configuration du banc (lab/banc/k3s-agent-config.yaml) ; k3d fournit le jeton et l'adresse du serveur.
const refAgent = parse(readFileSync(`${racine}lab/banc/k3s-agent-config.yaml`, 'utf8'));
export const ECARTS_AGENT = {
  'token-file': undefined,
  server: undefined,
  'kubelet-arg': [...refAgent['kubelet-arg'], ...KUBELET_SIMULATION],
};
const agent = Object.fromEntries(Object.entries({ ...refAgent, ...ECARTS_AGENT }).filter(([, v]) => v !== undefined));
if (process.argv[3] !== undefined) writeFileSync(process.argv[3], stringify(agent));
