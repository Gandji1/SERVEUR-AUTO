import { Ajv2020 } from 'ajv/dist/2020.js';
import { parseAllDocuments } from 'yaml';
import schema from '../souverain.schema.json' with { type: 'json' };
import { alphaAdmis, type MesuresMemoire } from './reservation.js';

export interface Ressources {
  readonly cpu: string;
  readonly memory: string;
}

export interface Manifeste {
  readonly apiVersion: 'souverain/v1';
  readonly kind: 'Application';
  readonly metadata: { readonly name: string; readonly organization: string };
  readonly spec: {
    readonly domain: string;
    readonly class: 'statique' | 'bronze' | 'argent' | 'or';
    readonly port?: number;
    readonly resources?: { readonly requests?: Ressources; readonly limits: Ressources };
    readonly services?: {
      readonly database?: { readonly engine: 'postgresql' | 'mariadb' | 'sqlite'; readonly quota: string };
      readonly objects?: { readonly quota: string; readonly maxFileSize?: string };
      readonly cache?: { readonly memory: string };
      /** DAT-16 : lieu des sessions (base, cache ou mémoire d'instance). */
      readonly sessions?: 'base' | 'cache' | 'memoire';
      readonly volumes?: readonly { readonly name: string; readonly size: string; readonly mountPath: string }[];
    };
    readonly health?: { readonly readiness: string; readonly liveness: string };
    readonly offline?: {
      readonly level: 'aucun' | 'L' | 'A' | 'N';
      readonly routes?: readonly string[];
      readonly quotaMb?: number;
      readonly syncSdk?: string;
    };
    readonly [cle: string]: unknown;
  };
}

/** Quotas de l'organisation, en octets et en millicœurs. */
export interface Quotas {
  readonly memoireOctets: number;
  readonly processeurMillicoeurs: number;
  readonly disqueOctets: number;
}

/** Contexte d'exécution de la validation : jamais facultatif (APP-16, APP-03). */
export interface Contexte {
  readonly quotas: Quotas;
  /** Hôte du registre d'images interne (Zot, ADR-19), par exemple « registre.internal ». */
  readonly registreInterne: string;
  /** CLU-15 : mesures observées de la mémoire de CETTE application ; sans elles, α < 1 est refusé. */
  readonly mesuresMemoire?: MesuresMemoire;
}

/** Premiers segments de montage réservés au système (APP-13). */
export const SEGMENTS_SYSTEME: ReadonlySet<string> = new Set([
  'proc',
  'sys',
  'dev',
  'etc',
  'run',
  'var',
  'usr',
  'bin',
  'sbin',
  'lib',
  'lib64',
  'boot',
  'root',
  'tmp',
]);

export interface Erreur {
  readonly chemin: string;
  readonly code: string;
  readonly message: string;
}

const ajv = new Ajv2020({ allErrors: true, strict: true });
const valider = ajv.compile(schema);

import { octets, millicoeurs } from './unites.js';

export { octets, millicoeurs };

/** Valide un manifeste : schéma (APP-04, APP-16), règles sémantiques (DAT-07, CLU-15, E-23) et quotas (APP-16). */
export function validerManifeste(document: unknown, contexte: Contexte): Erreur[] {
  if (!valider(document)) {
    return (valider.errors ?? []).map((e) => ({
      chemin: e.instancePath || '/',
      code: `SCHEMA_${e.keyword.toUpperCase()}`,
      message: e.message ?? 'non conforme',
    }));
  }
  // Le schéma vient d'être vérifié : la forme est celle de Manifeste.
  const m = document as unknown as Manifeste;
  return [...reglesSemantiques(m, contexte), ...reglesQuotas(m, contexte.quotas)];
}

function reglesSemantiques(m: Manifeste, contexte: Contexte): Erreur[] {
  const erreurs: Erreur[] = [];
  const s = m.spec;
  const ajouter = (chemin: string, code: string, message: string): void => {
    erreurs.push({ chemin, code, message });
  };
  if (s.class === 'statique') {
    for (const champ of ['port', 'resources', 'services', 'health'] as const) {
      if (s[champ] !== undefined)
        ajouter(`/spec/${champ}`, 'STATIQUE_INCOMPATIBLE', `${champ} interdit en classe statique`);
    }
  } else {
    if (s.port === undefined) ajouter('/spec/port', 'PORT_REQUIS', 'port requis hors classe statique');
    if (s.resources === undefined) ajouter('/spec/resources', 'RESSOURCES_REQUISES', 'CLU-10 : limites requises');
    if (s.health === undefined) ajouter('/spec/health', 'SONDES_REQUISES', 'sondes de santé requises');
  }
  const req = s.resources?.requests;
  const lim = s.resources?.limits;
  if (req && lim) {
    if (millicoeurs(req.cpu) > millicoeurs(lim.cpu))
      ajouter('/spec/resources/requests/cpu', 'RESERVATION_SUPERIEURE', 'réservation > limite');
    if (octets(req.memory) > octets(lim.memory))
      ajouter('/spec/resources/requests/memory', 'RESERVATION_SUPERIEURE', 'réservation > limite');
    const alpha = alphaAdmis(s.class, octets(req.memory), octets(lim.memory), contexte.mesuresMemoire);
    if (!alpha.admis)
      ajouter(
        '/spec/resources/requests/memory',
        alpha.code,
        'CLU-15 et E-27 : α < 1 seulement sur 14 jours de mesures, hors classe Or, accepté par le propriétaire',
      );
  }
  if (s.services?.database?.engine === 'sqlite' && (s.class === 'argent' || s.class === 'or')) {
    ajouter('/spec/services/database/engine', 'SQLITE_CLASSE', 'DAT-07 : SQLite exclu des classes Argent et Or');
  }
  if ((s.class === 'argent' || s.class === 'or') && (s.services?.volumes?.length ?? 0) > 0) {
    ajouter('/spec/services/volumes', 'ETAT_LOCAL_PARTAGE', 'DAT-16 : pas de volume partagé en Argent et Or');
  }
  if (s.class === 'argent' || s.class === 'or') {
    // DAT-16 : sessions dans la base ou Valkey, jamais en mémoire d'instance ; la déclaration est exigée.
    const sessions = s.services?.sessions;
    if (sessions === undefined)
      ajouter(
        '/spec/services/sessions',
        'SESSIONS_NON_DECLAREES',
        'DAT-16 : lieu des sessions à déclarer en Argent et Or',
      );
    else if (sessions === 'memoire')
      ajouter(
        '/spec/services/sessions',
        'SESSIONS_EN_MEMOIRE',
        'DAT-16 : sessions en mémoire d’instance interdites en Argent et Or',
      );
    else if (s.services?.[sessions === 'base' ? 'database' : 'cache'] === undefined)
      ajouter(
        '/spec/services/sessions',
        'SESSIONS_SANS_SERVICE',
        `DAT-16 : sessions déclarées dans « ${sessions === 'base' ? 'database' : 'cache'} » sans ce service`,
      );
  }
  const image = (s['source'] as { image?: string } | undefined)?.image;
  if (image !== undefined && !image.startsWith(`${contexte.registreInterne}/`)) {
    ajouter('/spec/source/image', 'REGISTRE_EXTERNE', 'APP-03 et SEC-11 : image du registre interne seulement');
  }
  (s.services?.volumes ?? []).forEach((v, i) => {
    if (SEGMENTS_SYSTEME.has(v.mountPath.split('/')[1] ?? '')) {
      ajouter(`/spec/services/volumes/${String(i)}/mountPath`, 'MONTAGE_SYSTEME', 'APP-13 : chemin système interdit');
    }
  });
  if (s.offline?.level === 'A' && s.offline.syncSdk === undefined) {
    ajouter('/spec/offline/syncSdk', 'SDK_REQUIS', 'E-23 : le niveau A exige le SDK de synchronisation');
  }
  return erreurs;
}

function reglesQuotas(m: Manifeste, q: Quotas): Erreur[] {
  const erreurs: Erreur[] = [];
  const s = m.spec;
  const lim = s.resources?.limits;
  const cache = s.services?.cache ? octets(s.services.cache.memory) : 0;
  if ((lim ? octets(lim.memory) : 0) + cache > q.memoireOctets)
    erreurs.push({ chemin: '/spec/resources/limits/memory', code: 'QUOTA_MEMOIRE', message: 'APP-16 : quota mémoire' });
  if (lim && millicoeurs(lim.cpu) > q.processeurMillicoeurs)
    erreurs.push({
      chemin: '/spec/resources/limits/cpu',
      code: 'QUOTA_PROCESSEUR',
      message: 'APP-16 : quota processeur',
    });
  const disque =
    (s.services?.database ? octets(s.services.database.quota) : 0) +
    (s.services?.objects ? octets(s.services.objects.quota) : 0) +
    (s.services?.volumes ?? []).reduce((total, v) => total + octets(v.size), 0);
  if (disque > q.disqueOctets)
    erreurs.push({ chemin: '/spec/services', code: 'QUOTA_DISQUE', message: 'APP-16 : quota disque' });
  return erreurs;
}

/**
 * APP-04 : lecture stricte d'un fichier souverain.yaml. Refuse les clés en double, les alias et ancres (pas
 * d'expansion abusive), les étiquettes YAML et les documents multiples, puis valide le manifeste.
 */
export function chargerManifeste(texte: string, contexte: Contexte): { manifeste?: Manifeste; erreurs: Erreur[] } {
  if (texte.length > 256 * 1024)
    return { erreurs: [{ chemin: '/', code: 'YAML_TROP_GRAND', message: 'APP-04 : 256 Kio au plus' }] };
  const docs = parseAllDocuments(texte, { uniqueKeys: true, strict: true, prettyErrors: false });
  if (!Array.isArray(docs) || docs.length !== 1) {
    return { erreurs: [{ chemin: '/', code: 'YAML_MULTIPLE', message: 'APP-04 : un seul document' }] };
  }
  const doc = docs[0];
  if (doc === undefined) return { erreurs: [{ chemin: '/', code: 'YAML_VIDE', message: 'APP-04 : document vide' }] };
  const erreurs: Erreur[] = [...doc.errors, ...doc.warnings].map((e) => ({
    chemin: '/',
    code: `YAML_${e.code}`,
    message: e.message,
  }));
  if (erreurs.length > 0) return { erreurs };
  let valeur: unknown;
  try {
    valeur = doc.toJS({ maxAliasCount: 0 });
  } catch {
    return { erreurs: [{ chemin: '/', code: 'YAML_ALIAS', message: 'APP-04 : ancres et alias interdits' }] };
  }
  const e = validerManifeste(valeur, contexte);
  return e.length === 0 ? { manifeste: valeur as Manifeste, erreurs: [] } : { erreurs: e };
}
