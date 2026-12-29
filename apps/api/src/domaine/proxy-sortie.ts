import type pg from 'pg';
import { ETIQUETTE_APPLICATION } from '@souverainnet/contracts';
import { transaction } from '../donnees/base.js';
import { ingererJournalProxy, rendreConfigurationProxy, type OptionsProxy } from './config-proxy-sortie.js';
import { espaceDe, type ObjetKube, type PorteEspaces } from './deploiement.js';
import { reglesEffectives, synchroniserDemandes, type RegleEffective } from './sorties.js';

/**
 * T5-01, SVC-11, APP-12 — réconciliateur du proxy de sortie (ADM-13 : le registre est l'état désiré ; la configuration
 * du proxy et les politiques réseau en sont déduites, jamais l'inverse). Un tour, idempotent (INV-07) :
 *  1. aligne les règles sur les manifestes (synchroniserDemandes) ;
 *  2. inscrit au journal ce que le proxy a vu depuis le dernier tour (tout sortant, autorisé ou refusé) ;
 *  3. calcule les règles effectives (approuvées, non expirées, toujours déclarées, quota non épuisé) ;
 *  4. réécrit la configuration du proxy et le recharge si elle a changé ;
 *  5. ouvre, dans l'espace de chaque application servie, la SEULE sortie vers son port du proxy ; la ferme sinon.
 */

/** Où vit le proxy dans la grappe de la région (infra/proxy-sortie/proxy-sortie.yaml). */
export interface EmplacementProxy {
  readonly espace: string;
  /** Étiquettes des pods du proxy (sélecteur des politiques réseau, jamais « tout l'espace »). */
  readonly pods: Readonly<Record<string, string>>;
  readonly service: string;
}
export const EMPLACEMENT_PROXY_DEFAUT: EmplacementProxy = {
  espace: 'souverain-sortie',
  pods: { 'app.kubernetes.io/name': 'proxy-sortie' },
  service: 'proxy-sortie',
};

export const POLITIQUE_SORTIE = 'sortie-proxy';
export const CONFIGURATION_PROXY = 'proxy-sortie';

/** Politique du côté application (APP-12) : la seule sortie ouverte vers l'extérieur de l'espace est le port du proxy. */
const politiqueApplication = (r: RegleEffective, e: EmplacementProxy): ObjetKube => ({
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: { name: POLITIQUE_SORTIE, namespace: espaceDe(r.identifiant) },
  spec: {
    podSelector: { matchLabels: { [ETIQUETTE_APPLICATION]: r.identifiant } },
    policyTypes: ['Egress'],
    egress: [
      {
        to: [
          {
            namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': e.espace } },
            podSelector: { matchLabels: { ...e.pods } },
          },
        ],
        ports: [{ protocol: 'TCP', port: r.portProxy }],
      },
    ],
  },
});

/** Politique du côté proxy : le port d'une application n'est joignable que depuis l'espace de CETTE application. */
const politiqueProxy = (r: RegleEffective, e: EmplacementProxy): ObjetKube => ({
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: { name: `entree-${r.identifiant}`, namespace: e.espace },
  spec: {
    podSelector: { matchLabels: { ...e.pods } },
    policyTypes: ['Ingress'],
    ingress: [
      {
        from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': espaceDe(r.identifiant) } } }],
        ports: [{ protocol: 'TCP', port: r.portProxy }],
      },
    ],
  },
});

/** Variables d'environnement usuelles des clients HTTP, lues par l'application (envFrom optionnel, deploiement.ts). */
const configurationClient = (r: RegleEffective, e: EmplacementProxy): ObjetKube => {
  const url = `http://${e.service}.${e.espace}.svc.cluster.local:${String(r.portProxy)}`;
  const aucun = 'localhost,127.0.0.1,.svc,.cluster.local';
  return {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: CONFIGURATION_PROXY, namespace: espaceDe(r.identifiant) },
    data: {
      HTTP_PROXY: url,
      HTTPS_PROXY: url,
      http_proxy: url,
      https_proxy: url,
      NO_PROXY: aucun,
      no_proxy: aucun,
    },
  };
};

/** Objets de grappe déduits des règles effectives : un jeu par application, plus le Service du proxy (un port par application). */
export function objetsReseauSortie(
  regles: readonly RegleEffective[],
  e: EmplacementProxy = EMPLACEMENT_PROXY_DEFAUT,
): ObjetKube[] {
  const parApp = new Map<string, RegleEffective>();
  for (const r of regles) if (!parApp.has(r.applicationId)) parApp.set(r.applicationId, r);
  const apps = [...parApp.values()].sort((a, b) => a.portProxy - b.portProxy);
  const objets: ObjetKube[] = [
    {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name: e.service, namespace: e.espace },
      spec: {
        selector: { ...e.pods },
        // Un Service doit exposer au moins un port : un port d'attente, fermé par l'absence de politique d'entrée.
        ports: (apps.length > 0 ? apps.map((a) => a.portProxy) : [3128]).map((p) => ({
          name: `p${String(p)}`,
          port: p,
          targetPort: p,
          protocol: 'TCP',
        })),
      },
    },
  ];
  for (const a of apps) objets.push(politiqueApplication(a, e), politiqueProxy(a, e), configurationClient(a, e));
  return objets;
}

/** Entrées de l'extérieur du tour : ce que le proxy a vu, sa configuration, son rechargement, la grappe. */
export interface PorteProxy {
  /** Lignes du journal du proxy pas encore inscrites, avec leur clé de source (instance:fichier:décalage). */
  lireJournal(): Promise<readonly { readonly cle: string; readonly ligne: string }[]>;
  /** Écrit la configuration ; vrai si elle diffère de la précédente (le proxy doit alors être rechargé). */
  ecrireConfiguration(texte: string): Promise<boolean>;
  recharger(): Promise<void>;
  /** Marque les lignes inscrites (le décalage n'avance qu'une fois l'inscription validée). */
  acquitter(): Promise<void>;
}

export interface ResultatTour {
  readonly creees: number;
  readonly revoquees: number;
  readonly journal: number;
  readonly actives: number;
  readonly epuisees: number;
  readonly rechargee: boolean;
}

export async function tourProxySortie(o: {
  readonly pool: pg.Pool;
  readonly proxy: PorteProxy;
  readonly grappe?: PorteEspaces;
  readonly emplacement?: EmplacementProxy;
  readonly options?: OptionsProxy;
  readonly maintenant?: () => Date;
}): Promise<ResultatTour> {
  const maintenant = o.maintenant ?? ((): Date => new Date());
  const e = o.emplacement ?? EMPLACEMENT_PROXY_DEFAUT;
  const x = { auteur: 'systeme:proxy-sortie', correlation: 'proxy-sortie' };
  const sync = await transaction(o.pool, (c) => synchroniserDemandes(c, x));
  const avant = await reglesEffectives(o.pool, maintenant());
  const lignes = await o.proxy.lireJournal();
  const ing = await ingererJournalProxy(o.pool, lignes, avant);
  await o.proxy.acquitter();
  // Les quotas se lisent dans le journal : ils sont recomptés APRÈS l'inscription de ce que le proxy vient de voir.
  const { actives, epuisees } = await reglesEffectives(o.pool, maintenant());
  const changee = await o.proxy.ecrireConfiguration(rendreConfigurationProxy(actives, o.options));
  if (changee) await o.proxy.recharger();
  if (o.grappe !== undefined) {
    await o.grappe.appliquer(objetsReseauSortie(actives, e));
    // Une application qui n'est plus servie perd sa sortie : ses politiques sont retirées (échec fermé).
    const servies = new Set(actives.map((r) => r.applicationId));
    const ports = await o.pool.query<{ application_id: string; identifiant: string }>(
      `SELECT p.application_id, a.identifiant_technique AS identifiant FROM ports_proxy_sortie p
         JOIN applications a ON a.id = p.application_id`,
    );
    for (const p of ports.rows) {
      if (servies.has(p.application_id)) continue;
      await o.grappe.supprimer('NetworkPolicy', espaceDe(p.identifiant), POLITIQUE_SORTIE);
      await o.grappe.supprimer('NetworkPolicy', e.espace, `entree-${p.identifiant}`);
      await o.grappe.supprimer('ConfigMap', espaceDe(p.identifiant), CONFIGURATION_PROXY);
    }
  }
  return {
    creees: sync.creees,
    revoquees: sync.revoquees,
    journal: ing.inserees,
    actives: actives.length,
    epuisees: epuisees.length,
    rechargee: changee,
  };
}
