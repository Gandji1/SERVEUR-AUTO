import type pg from 'pg';
import { RESERVEES_V4, RESERVEES_V6 } from '../http/sortie.js';
import type { RegleEffective } from './sorties.js';

/**
 * T5-01, SVC-11 — configuration et journal du proxy de sortie (Squid, ADR-49).
 *
 * La configuration est ENTIÈREMENT déduite des règles effectives de la base (sorties.ts) : une écriture à la main
 * n'a pas cours, le réconciliateur la réécrit. Elle est déterministe (même règles, mêmes octets) : le proxy n'est
 * rechargé que si elle change. Tout ce qui n'est pas explicitement permis est refusé (« http_access deny all »).
 */

export interface OptionsProxy {
  /** Plages refusées APRÈS résolution du nom : un domaine déclaré qui résout vers l'interne est refusé (rebond DNS). */
  readonly adressesRefusees?: readonly string[];
  /** Fichier du journal d'accès lu par l'ingestion. */
  readonly journal?: string;
  /** Plafond d'un corps de requête ou de réponse, en octets. VALEUR SANS SOURCE : décision du MOA. */
  readonly corpsMaxOctets?: number;
}

export const CORPS_MAX_DEFAUT = 10 * 1024 * 1024;
export const JOURNAL_PROXY_DEFAUT = '/var/log/squid/souverain.log';
/** Formats du journal d'accès, lu par analyserLigneProxy : horodatage, port d'écoute, résultat, statut, octets, méthode, URL. */
export const FORMAT_JOURNAL = 'souverain %ts.%03tu %>lp %Ss %>Hs %>st %<st %rm %ru';

export const adressesInternesParDefaut = (): string[] => [
  ...RESERVEES_V4.map(([a, n]) => `${a}/${String(n)}`),
  ...RESERVEES_V6.map(([a, n]) => `${a}/${String(n)}`),
];

/** Nom d'une destination dans la configuration : dérivé du port d'écoute et du rang, jamais d'une saisie. */
const nom = (port: number, rang: number, genre: 'h' | 'p'): string => `r${String(port)}_${String(rang)}${genre}`;

const NOM_SUR = /^[a-z0-9.-]+$/;

export function rendreConfigurationProxy(regles: readonly RegleEffective[], o: OptionsProxy = {}): string {
  const refusees = o.adressesRefusees ?? adressesInternesParDefaut();
  const parPort = new Map<number, RegleEffective[]>();
  for (const r of regles) {
    // Défense en profondeur : la base impose déjà la forme du nom ; une valeur douteuse n'entre jamais dans le fichier.
    if (!NOM_SUR.test(r.hote) || !Number.isInteger(r.port) || !Number.isInteger(r.portProxy)) continue;
    parPort.set(r.portProxy, [...(parPort.get(r.portProxy) ?? []), r]);
  }
  const ports = [...parPort.keys()].sort((a, b) => a - b);
  const l: string[] = [
    '# Généré par le réconciliateur du proxy de sortie (T5-01, SVC-11) : ne pas modifier à la main.',
    'visible_hostname proxy-sortie',
    'cache deny all',
    'via off',
    'forwarded_for delete',
    'dns_v4_first on',
    'connect_timeout 30 seconds',
    'shutdown_lifetime 5 seconds',
    `request_body_max_size ${String(o.corpsMaxOctets ?? CORPS_MAX_DEFAUT)} bytes`,
    `reply_body_max_size ${String(o.corpsMaxOctets ?? CORPS_MAX_DEFAUT)} bytes`,
    `logformat ${FORMAT_JOURNAL}`,
    `access_log stdio:${o.journal ?? JOURNAL_PROXY_DEFAUT} souverain`,
    'cache_log stdio:/dev/stderr',
    'pid_filename /tmp/squid.pid',
    '',
  ];
  for (const p of ports) l.push(`http_port ${String(p)} name=a${String(p)}`);
  l.push('');
  if (refusees.length > 0) {
    for (const r of refusees) l.push(`acl internes dst ${r}`);
    l.push('http_access deny internes', '');
  }
  for (const p of ports) {
    // Ordre fixe, quel que soit l'ordre d'entrée : le proxy n'est rechargé que si la configuration change vraiment.
    const lot = [...(parPort.get(p) ?? [])].sort((a, b) => a.hote.localeCompare(b.hote) || a.port - b.port);
    l.push(`acl app${String(p)} myportname a${String(p)}`);
    lot.forEach((r, i) => {
      l.push(`acl ${nom(p, i, 'h')} dstdomain ${r.hote}`, `acl ${nom(p, i, 'p')} port ${String(r.port)}`);
      l.push(`http_access allow app${String(p)} ${nom(p, i, 'h')} ${nom(p, i, 'p')}`);
    });
    l.push('');
  }
  l.push('http_access deny all', '');
  return l.join('\n');
}

// ── Journal ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface LigneProxy {
  readonly instant: Date;
  readonly portProxy: number;
  readonly resultat: string;
  readonly statut: number;
  readonly octetsEnvoyes: number;
  readonly octetsRecus: number;
  readonly methode: string;
  /** Nom d'hôte ou adresse seuls : le chemin et la requête d'une URL ne sont JAMAIS conservés (jetons possibles). */
  readonly hote: string;
  readonly port: number | null;
}

const HOTE_JOURNAL = /^[a-z0-9.:-]{1,253}$/;

/** Hôte et port d'une URL de requête (« host:443 » du CONNECT, ou « http://host[:port]/… ») ; sans chemin ni requête. */
export function destinationDe(ru: string): { hote: string; port: number | null } {
  let port: number | null = null;
  const abs = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@?#]*@)?(\[[0-9a-f:.]+\]|[^/:?#]+)(?::(\d{1,5}))?(?:[/?#]|$)/i.exec(ru);
  const nu = /^(\[[0-9a-f:.]+\]|[^/:?#@]+):(\d{1,5})$/i.exec(ru);
  const m = abs ?? nu;
  if (m?.[1] === undefined) return { hote: 'invalide', port: null };
  let hote = m[1].replace(/^\[|\]$/g, '').toLowerCase();
  if (m[2] !== undefined) port = Number(m[2]);
  else if (abs !== null) port = /^https/i.test(ru) ? 443 : /^http/i.test(ru) ? 80 : null;
  if (port !== null && port > 65535) port = null;
  if (!HOTE_JOURNAL.test(hote)) hote = 'invalide';
  return { hote, port };
}

export function analyserLigneProxy(ligne: string): LigneProxy | undefined {
  const c = ligne.trim().split(/\s+/);
  if (c.length !== 8) return undefined;
  const [ts, lp, ss, hs, env, rec, rm, ru] = c as [string, string, string, string, string, string, string, string];
  const t = Number(ts);
  const nombres = [lp, hs, env, rec].map((n) => (/^\d{1,15}$/.test(n) ? Number(n) : NaN));
  if (!Number.isFinite(t) || nombres.some((n) => Number.isNaN(n))) return undefined;
  if (!/^[A-Z_]{3,40}$/.test(ss) || !/^[A-Z_]{1,20}$/.test(rm)) return undefined;
  const d = destinationDe(ru);
  return {
    instant: new Date(Math.round(t * 1000)),
    portProxy: nombres[0] ?? 0,
    resultat: ss,
    statut: nombres[1] ?? 0,
    octetsEnvoyes: nombres[2] ?? 0,
    octetsRecus: nombres[3] ?? 0,
    methode: rm,
    hote: d.hote,
    port: d.port,
  };
}

/** Le proxy a-t-il REFUSÉ la requête ? Un refus de politique se lit à « DENIED » ou au statut 403 du proxy. */
export const refusee = (l: LigneProxy): boolean => l.resultat.includes('DENIED') || l.statut === 403;

export interface ResultatIngestion {
  readonly inserees: number;
  readonly dejaVues: number;
  readonly ignorees: number;
}

/**
 * Inscrit les lignes du journal du proxy dans journal_sortie (SVC-11 : tout sortant, autorisé ou refusé). Idempotent :
 * la clé de source (instance:fichier:décalage) est unique. Le motif d'un refus se déduit de l'état des règles :
 * quota épuisé (QUOTA), règle servie mais refusée après résolution (ADRESSE_INTERNE), port inconnu, sinon non autorisée.
 */
export async function ingererJournalProxy(
  pool: pg.Pool,
  lignes: readonly { readonly cle: string; readonly ligne: string }[],
  contexte: {
    readonly actives: readonly RegleEffective[];
    readonly epuisees: readonly RegleEffective[];
  },
): Promise<ResultatIngestion> {
  const ports = await pool.query<{ port: number; application_id: string }>(
    'SELECT port, application_id FROM ports_proxy_sortie',
  );
  const appDuPort = new Map(ports.rows.map((r) => [r.port, r.application_id]));
  const a = (r: RegleEffective, l: LigneProxy): boolean =>
    r.portProxy === l.portProxy && r.hote === l.hote && r.port === l.port;
  let inserees = 0;
  let dejaVues = 0;
  let ignorees = 0;
  for (const { cle, ligne } of lignes) {
    const l = analyserLigneProxy(ligne);
    if (l === undefined) {
      ignorees++;
      continue;
    }
    // Une requête abandonnée par le client avant toute décision n'est ni un refus ni une sortie.
    if (l.resultat === 'NONE_NONE' && l.statut === 0) {
      ignorees++;
      continue;
    }
    const app = appDuPort.get(l.portProxy) ?? null;
    const refus = refusee(l);
    let motif: string | null = null;
    if (refus) {
      if (app === null) motif = 'PORT_INCONNU';
      else if (contexte.epuisees.some((r) => a(r, l))) motif = 'QUOTA';
      else if (contexte.actives.some((r) => a(r, l))) motif = 'ADRESSE_INTERNE';
      else motif = 'NON_AUTORISEE';
    }
    const r = await pool.query(
      `INSERT INTO journal_sortie (cle_source, instant, application_id, port_proxy, hote, port, methode, decision, motif,
                                   octets_envoyes, octets_recus)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (cle_source) DO NOTHING`,
      [
        cle.slice(0, 200),
        l.instant,
        app,
        l.portProxy,
        l.hote,
        l.port,
        l.methode,
        refus ? 'REFUSEE' : 'AUTORISEE',
        motif,
        l.octetsEnvoyes,
        l.octetsRecus,
      ],
    );
    if (r.rowCount === 1) inserees++;
    else dejaVues++;
  }
  return { inserees, dejaVues, ignorees };
}
