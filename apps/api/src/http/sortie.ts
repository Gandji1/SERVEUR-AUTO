import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { Socket } from 'node:net';
import tls from 'node:tls';

/**
 * E-14 (§4) et API-06 : toute requête sortante du plan de contrôle (crochets) passe par ce module.
 *  - https uniquement, sans identifiants dans l'URL, port 443 ou ≥ 1024 ;
 *  - résolution faite une seule fois ; si UNE adresse résolue est interne ou réservée, la sortie est refusée
 *    (pas de choix « heureux » dans un tourniquet DNS) ; la connexion vise l'adresse vérifiée, le nom ne sert
 *    qu'à SNI, au contrôle du certificat et à l'en-tête Host (aucun rebond DNS possible) ;
 *  - aucune redirection suivie (3xx : refus définitif) ; délai et taille de réponse bornés ;
 *  - en production, passage par le proxy de sortie (SVC-11) en tunnel CONNECT vers l'adresse vérifiée.
 */
export type CodeSortie =
  | 'EGRESS_URL_REFUSED'
  | 'EGRESS_ADDRESS_REFUSED'
  | 'EGRESS_RESOLUTION_FAILED'
  | 'EGRESS_REDIRECT_REFUSED'
  | 'EGRESS_TIMEOUT'
  | 'EGRESS_TLS'
  | 'EGRESS_NETWORK'
  | 'EGRESS_PROXY';

export class ErreurSortie extends Error {
  constructor(
    readonly code: CodeSortie,
    /** Vrai si une nouvelle tentative ne peut pas réussir (destination refusée, redirection). */
    readonly definitive: boolean,
    message: string,
  ) {
    super(message);
  }
}

/** RFC 6890 et registres IANA des adresses spéciales, plus les préfixes qui embarquent une adresse IPv4. */
export const RESERVEES_V4 = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const;
export const RESERVEES_V6 = [
  ['::', 128],
  ['::1', 128],
  ['::', 96], // IPv4 compatible (dépréciée), ex. ::7f00:1
  ['::ffff:0:0:0', 96], // SIIT
  ['5f00::', 16], // SRv6
  ['3fff::', 20], // documentation
  // ::ffff:0:0/96 (IPv4 projetée) n'est PAS listée : BlockList compare toute adresse IPv4 aux règles IPv6
  // projetées, et cette règle refuserait tout IPv4. Une adresse projetée est ramenée à son IPv4 (adresseAdmise).
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23], // dont Teredo 2001::/32
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const;

export interface PolitiqueSortie {
  readonly refusees: BlockList;
  /** Plages internes du MOA déclarées (grappe, gestion, stockage, adresses publiques des nœuds). */
  readonly plagesInternes: readonly string[];
  /** Adresses exactes admises malgré les plages refusées : réservé aux essais ; refusé en production. */
  readonly exceptionsPourEssai: readonly string[];
  readonly proxy?: { readonly hote: string; readonly port: number };
  readonly delaiMs: number;
  readonly maxReponseOctets: number;
  /** Autorités de certification supplémentaires (PKI du MOA) ; sinon, celles du système. */
  readonly ca?: readonly (string | Buffer)[];
}

/**
 * Politique de production : plages réservées plus les plages internes du MOA (grappe, gestion, stockage),
 * fournies par la configuration du déploiement au format CIDR.
 */
export function politiqueSortie(
  plagesInternes: readonly string[],
  options: Partial<Omit<PolitiqueSortie, 'refusees' | 'exceptionsPourEssai'>> = {},
): PolitiqueSortie {
  const refusees = new BlockList();
  for (const [a, n] of RESERVEES_V4) refusees.addSubnet(a, n, 'ipv4');
  for (const [a, n] of RESERVEES_V6) refusees.addSubnet(a, n, 'ipv6');
  for (const p of plagesInternes) {
    const m = /^([0-9a-f.:]+)\/(\d{1,3})$/i.exec(p);
    const famille = m?.[1] ? isIP(m[1]) : 0;
    if (!m?.[1] || famille === 0 || Number(m[2]) > (famille === 4 ? 32 : 128))
      throw new Error(`plage interne invalide : ${p}`);
    refusees.addSubnet(m[1], Number(m[2]), famille === 4 ? 'ipv4' : 'ipv6');
  }
  return {
    refusees,
    plagesInternes: [...plagesInternes],
    exceptionsPourEssai: [],
    delaiMs: 10_000,
    maxReponseOctets: 64 * 1024,
    ...options,
  };
}

/** Adresse IPv4 embarquée dans une IPv6 projetée (::ffff:a.b.c.d ou ::ffff:hhhh:hhhh), sinon undefined. */
function ipv4Projetee(adresse: string): string | undefined {
  const pointee = /^(?:0{0,4}:){0,5}:?(?:0{0,4}:)?ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(adresse)?.[1];
  if (pointee !== undefined) return pointee;
  const hexa = /^(?:0{0,4}:){0,5}:?(?:0{0,4}:)?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(adresse);
  if (hexa?.[1] === undefined || hexa[2] === undefined) return undefined;
  const h = parseInt(hexa[1], 16);
  const l = parseInt(hexa[2], 16);
  return `${String(h >> 8)}.${String(h & 255)}.${String(l >> 8)}.${String(l & 255)}`;
}

/** Vrai si l'adresse est admise comme destination. Une IPv6 projetée est jugée sur son IPv4 embarquée. */
export function adresseAdmise(adresse: string, p: PolitiqueSortie): boolean {
  const famille = isIP(adresse);
  if (famille === 0) return false;
  if (p.exceptionsPourEssai.includes(adresse)) return true;
  if (famille === 4) return !p.refusees.check(adresse, 'ipv4');
  const v4 = ipv4Projetee(adresse);
  if (v4 !== undefined) return isIP(v4) === 4 && adresseAdmise(v4, p);
  return !p.refusees.check(adresse, 'ipv6');
}

export type Resolveur = (nom: string) => Promise<readonly string[]>;
export const resoudreSysteme: Resolveur = async (nom) =>
  (await lookup(nom, { all: true, order: 'verbatim' })).map((a) => a.address);

export interface Cible {
  readonly url: URL;
  readonly adresse: string;
  readonly port: number;
}

/** Résolutions simultanées au plus (une zone qui ne répond jamais ne monopolise pas le résolveur, S2-3). */
export const RESOLUTIONS_MAX = 16;
let resolutionsEnCours = 0;

/** Résolution bornée en durée (délai de la politique) et en nombre de résolutions simultanées. */
async function resoudreBorne(hote: string, resoudre: Resolveur, delaiMs: number): Promise<readonly string[]> {
  if (resolutionsEnCours >= RESOLUTIONS_MAX)
    throw new ErreurSortie('EGRESS_RESOLUTION_FAILED', false, 'résolveur saturé');
  resolutionsEnCours++;
  let minuterie: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      resoudre(hote),
      new Promise<never>((_ok, ko) => {
        minuterie = setTimeout(() => {
          ko(new ErreurSortie('EGRESS_RESOLUTION_FAILED', false, 'résolution trop lente'));
        }, delaiMs);
      }),
    ]);
  } catch (e) {
    if (e instanceof ErreurSortie) throw e;
    throw new ErreurSortie('EGRESS_RESOLUTION_FAILED', false, `résolution impossible : ${hote}`);
  } finally {
    clearTimeout(minuterie);
    resolutionsEnCours--;
  }
}

export async function verifierCible(
  brute: string,
  p: PolitiqueSortie,
  resoudre: Resolveur = resoudreSysteme,
): Promise<Cible> {
  let url: URL;
  try {
    url = new URL(brute);
  } catch {
    throw new ErreurSortie('EGRESS_URL_REFUSED', true, 'URL invalide');
  }
  const port = url.port === '' ? 443 : Number(url.port);
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || (port !== 443 && port < 1024))
    throw new ErreurSortie('EGRESS_URL_REFUSED', true, 'URL refusée : https, sans identifiants, port 443 ou ≥ 1024');
  const hote = url.hostname.replace(/^\[(.*)\]$/, '$1');
  let adresses: readonly string[];
  if (isIP(hote) !== 0) adresses = [hote];
  else {
    if (hote.endsWith('.') || !/^[a-z0-9.-]+$/i.test(hote))
      throw new ErreurSortie('EGRESS_URL_REFUSED', true, 'nom d’hôte refusé');
    adresses = await resoudreBorne(hote, resoudre, p.delaiMs);
  }
  if (adresses.length === 0) throw new ErreurSortie('EGRESS_RESOLUTION_FAILED', false, `aucune adresse : ${hote}`);
  const refusee = adresses.find((a) => !adresseAdmise(a, p));
  if (refusee !== undefined)
    throw new ErreurSortie(
      'EGRESS_ADDRESS_REFUSED',
      true,
      `destination interne ou réservée refusée (${hote} → ${refusee})`,
    );
  return { url, adresse: adresses[0] ?? '', port };
}

function tunnel(p: PolitiqueSortie, c: Cible): Promise<Socket> {
  const proxy = p.proxy;
  if (proxy === undefined) throw new Error('pas de proxy');
  const cible = `${c.adresse.includes(':') ? `[${c.adresse}]` : c.adresse}:${String(c.port)}`;
  return new Promise((ok, ko) => {
    const r = http.request({
      host: proxy.hote,
      port: proxy.port,
      method: 'CONNECT',
      path: cible,
      timeout: p.delaiMs,
      headers: { host: cible },
    });
    r.once('connect', (rep, socket) => {
      if (rep.statusCode === 200) ok(socket);
      else {
        socket.destroy();
        ko(new ErreurSortie('EGRESS_PROXY', false, `proxy de sortie : ${String(rep.statusCode)}`));
      }
    });
    r.once('timeout', () => r.destroy(new ErreurSortie('EGRESS_TIMEOUT', false, 'délai dépassé (proxy)')));
    r.once('error', (e) => {
      ko(e instanceof ErreurSortie ? e : new ErreurSortie('EGRESS_PROXY', false, 'proxy de sortie injoignable'));
    });
    r.end();
  });
}

export interface Reponse {
  readonly statut: number;
}

/** Envoie une requête POST vers une cible vérifiée ; renvoie le statut. Le corps de la réponse est borné et ignoré. */
export async function envoyer(
  brute: string,
  entetes: Readonly<Record<string, string>>,
  corps: Buffer,
  p: PolitiqueSortie,
  resoudre: Resolveur = resoudreSysteme,
): Promise<Reponse> {
  const c = await verifierCible(brute, p, resoudre);
  const socket = p.proxy === undefined ? undefined : await tunnel(p, c);
  return new Promise<Reponse>((ok, ko) => {
    const options: https.RequestOptions = {
      host: c.adresse,
      port: c.port,
      servername: isIP(c.url.hostname) === 0 ? c.url.hostname : '',
      method: 'POST',
      path: `${c.url.pathname}${c.url.search}`,
      headers: { ...entetes, host: c.url.host, 'content-length': String(corps.length) },
      timeout: p.delaiMs,
      agent: false,
      ...(p.ca !== undefined ? { ca: [...p.ca] } : {}),
      ...(socket !== undefined
        ? {
            createConnection: () =>
              tls.connect({
                socket,
                // Sans nom (URL à adresse littérale), le certificat est vérifié contre l'adresse, pas contre le proxy.
                host: c.adresse,
                servername: isIP(c.url.hostname) === 0 ? c.url.hostname : '',
                ...(p.ca !== undefined ? { ca: [...p.ca] } : {}),
              }),
          }
        : {}),
    };
    const r = https.request(options, (rep) => {
      const statut = rep.statusCode ?? 0;
      let recu = 0;
      rep.on('data', (b: Buffer) => {
        recu += b.length;
        if (recu > p.maxReponseOctets) rep.destroy();
      });
      rep.on('close', () => {
        if (statut >= 300 && statut < 400)
          ko(new ErreurSortie('EGRESS_REDIRECT_REFUSED', true, `redirection refusée (${String(statut)})`));
        else ok({ statut });
      });
      rep.resume();
    });
    const delai = setTimeout(() => r.destroy(new ErreurSortie('EGRESS_TIMEOUT', false, 'délai dépassé')), p.delaiMs);
    r.once('close', () => {
      clearTimeout(delai);
    });
    r.once('timeout', () => r.destroy(new ErreurSortie('EGRESS_TIMEOUT', false, 'délai dépassé')));
    r.once('error', (e: Error & { code?: string }) => {
      if (e instanceof ErreurSortie) ko(e);
      else if (/CERT|SSL|TLS|SELF_SIGNED|ALTNAME/i.test(`${e.code ?? ''} ${e.message}`))
        ko(new ErreurSortie('EGRESS_TLS', false, 'échec TLS (certificat ou négociation)'));
      else ko(new ErreurSortie('EGRESS_NETWORK', false, 'échec réseau'));
    });
    r.end(corps);
  });
}
