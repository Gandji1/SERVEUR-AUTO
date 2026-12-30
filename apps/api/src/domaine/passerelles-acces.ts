/**
 * T4-01, T4-02 — blocs de passerelle de l'accès sans installation, GÉNÉRÉS depuis le registre (PKI-07) avec le reste de la
 * configuration : jamais écrits à la main.
 *
 *  1. Domaine d'amorçage (`acces.<domaine>`, CLI-02) : n'admet que les chemins publics de l'activation, du fichier
 *     d'amorçage signé, du portail et du code QR, réécrits vers l'API ; tout autre chemin est un 404 net (le domaine
 *     d'amorçage ne relaie jamais le contenu d'un site : erratum E-01).
 *  2. Domaines de contenus (E-01) : UNE ORIGINE WEB PAR SITE (`<forme aplatie>.c.<domaine-contenus>`, jamais par chemin),
 *     un certificat générique par domaine de contenus ; le relais réécrit les témoins en « __Host- », n'en transmet que
 *     ceux-là, retire `Service-Worker-Allowed` et `Alt-Svc`, écrase `Forwarded` et `X-Forwarded-*`, réécrit `Location`,
 *     conserve la CSP du locataire. Pas de `Clear-Site-Data` : Chromium efface aussi le témoin-marqueur de la même réponse
 *     (boucle de purge, prouvé par essai) ; un changement de génération change l'ORIGINE (`--g<n>`), donc l'état. L'apex ne sert
 *     rien ; HSTS avec `includeSubDomains` et préchargement ; une sonde de joignabilité répond sur `sonde.c.<domaine>`.
 *
 * Même protection que la route d'un nom (limitation de débit, pare-feu applicatif, corps borné) : `interieurRoute`.
 */
import {
  analyserNomAcces,
  assetLinks,
  CHEMIN_ASSETLINKS,
  domainesActifs,
  estNomAcces,
  hoteAcces,
  hoteOrigineN0,
  hoteSonde,
  lireLiensAndroid,
  rolesContenusPour,
  ETIQUETTE_ORIGINES,
  type ConfigurationDomaines,
  type LiensAndroid,
  type DomainePublic,
} from '@souverainnet/contracts';
import {
  interieurRoute,
  lignesJournal,
  lignesTls,
  PAGE_SUSPENSION,
  STATUT_SUSPENSION,
  type NiveauxWaf,
  type OptionsPasserelle,
  type RoutePasserelle,
} from './passerelles.js';
import { nomZoneLimitation } from './passerelles-limites.js';
import { CSP_SITE_STATIQUE } from './site-statique.js';

/** Éléments statiques (environnement) et dynamiques (registre) de l'accès ; sans amont d'API ou sans configuration, rien n'est généré. */
export interface OptionsAcces {
  /** Adresse IP littérale et port de l'API (« 10.42.0.9:8443 ») : joignable depuis la passerelle, jamais publique. */
  readonly amontApi?: string;
  /** URL de l'API PowerDNS (E-18 §3 : validation DNS-01 des noms génériques seulement). Absent : certificat générique non émis. */
  readonly urlPowerDns?: string;
  readonly configuration?: ConfigurationDomaines;
  /** Génération du nom enregistré (« boutique.bni » → 1), lue au registre. */
  readonly generations?: ReadonlyMap<string, number>;
  readonly extensionsDeclarees?: ReadonlySet<string>;
  /** CLI-27 : paquet et empreintes de signature de l'application Android, pour les liens d'application vérifiés (T4-05). */
  readonly androidLiens?: LiensAndroid;
}

/** Valide la part statique (fichier de configuration des régions) : refus au démarrage plutôt qu'une configuration muette. */
export function controlerOptionsAcces(x: unknown): OptionsAcces {
  const a = x as { amontApi?: unknown; urlPowerDns?: unknown; androidLiens?: unknown } | null;
  if (
    a === null ||
    typeof a !== 'object' ||
    Object.keys(a).some((k) => k !== 'amontApi' && k !== 'urlPowerDns' && k !== 'androidLiens')
  )
    throw new Error('« acces » : objet { amontApi, urlPowerDns?, androidLiens? } attendu');
  if (typeof a.amontApi !== 'string' || !AMONT.test(a.amontApi))
    throw new Error('« acces.amontApi » : adresse IP littérale et port exigés (aucune résolution de nom)');
  if (a.urlPowerDns !== undefined && (typeof a.urlPowerDns !== 'string' || !URL_API.test(a.urlPowerDns)))
    throw new Error('« acces.urlPowerDns » : URL invalide');
  return {
    amontApi: a.amontApi,
    ...(a.urlPowerDns !== undefined ? { urlPowerDns: a.urlPowerDns } : {}),
    ...(a.androidLiens !== undefined ? { androidLiens: lireLiensAndroid(a.androidLiens) } : {}),
  };
}

/** Jeton d'accès à l'API PowerDNS : variable d'environnement de la passerelle (jamais dans le registre ni la configuration). */
export const VARIABLE_JETON_POWERDNS = 'PASSERELLE_PDNS_JETON';

const T = '\t';
const AMONT = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]{2,39}\]):\d{1,5}$/;
const URL_API = /^https?:\/\/[a-z0-9.:[\]-]{1,253}(\/[A-Za-z0-9_./-]{0,100})?$/;
/** Chemins PUBLICS du domaine d'amorçage (CLI-02) : activation, installateurs légers contrôlés (T4-03), application web (ADR-21), fichier signé, portail, QR. Rien d'autre. */
export const CHEMINS_AMORCAGE =
  '^/(ouvrir/[A-Za-z0-9][A-Za-z0-9.-]{0,252}|n2/[A-Za-z0-9][A-Za-z0-9.-]{0,252}|proposition/[A-Za-z0-9][A-Za-z0-9.-]{0,252}|amorcage[.]json|amorcage[.]json[.]sig|amorcage[.]json[.]sha256|installeurs|installeurs/[A-Za-z0-9][A-Za-z0-9._-]{0,99}|manifest[.]webmanifest|icone[.]svg|portail|qr[.]svg|psl)$';
export const HSTS_CONTENUS = 'max-age=31536000; includeSubDomains; preload';

/**
 * E-01 §4 : filtre des témoins reçus. Seuls les témoins « __Host- » (posés par le relais lui-même) sont transmis, préfixe
 * retiré ; un témoin posé par un site voisin avec `Domain=` (parent commun, tant que la PSL n'est pas inscrite) est ignoré.
 * Chaîne d'expressions régulières (Caddy `header_up`), éprouvée contre le Caddy réel : `;;` marque un témoin conservé,
 * qu'un navigateur ne peut jamais produire (le point-virgule n'existe pas dans un nom ni une valeur de témoin).
 */
export function enTetesTemoinsHaut(): string[] {
  return [
    'header_up Cookie "^" ";"',
    'header_up Cookie ";\\s*" ";"',
    'header_up Cookie ";;+" ";"',
    'header_up Cookie ";$" ""',
    'header_up Cookie ";__Host-([^;])" ";;$1"',
    'header_up Cookie "(^|[^;])(?:;[^;]+)+" "$1"',
    'header_up Cookie "^;;" ""',
    'header_up Cookie ";;" "; "',
  ];
}

/** E-01 §4 : chaque `Set-Cookie` du locataire devient un témoin « __Host- » (hôte seul, Secure, Path=/). */
export function enTetesTemoinsBas(): string[] {
  return [
    'header_down Set-Cookie "(?i);\\s*(?:domain|path)=[^;]*" ""',
    'header_down Set-Cookie "(?i);\\s*secure\\b[^;]*" ""',
    'header_down Set-Cookie "^" "__Host-"',
    'header_down Set-Cookie "$" "; Path=/; Secure"',
  ];
}

const echapperRegex = (nom: string): string => nom.replace(/[.]/g, '\\.');

/** Nom enregistré (deux dernières étiquettes) d'un nom de route : clé de la génération au registre. */
export const nomEnregistre = (nom: string): string => nom.split('.').slice(-2).join('.');

function lignesTlsGenerique(o: OptionsPasserelle, urlPowerDns: string | undefined): string[] {
  if (o.certificatsInternes === true || o.acme === undefined) return lignesTls(o);
  const base = lignesTls(o);
  if (urlPowerDns === undefined) return base;
  // E-18 §3 : la validation DNS-01 ne sert qu'aux noms génériques ; le jeton vient de l'environnement de la passerelle.
  const fin = base.lastIndexOf(`${T}${T}}`);
  return [
    ...base.slice(0, fin),
    `${T}${T}${T}dns powerdns {`,
    `${T}${T}${T}${T}server_url ${urlPowerDns}`,
    `${T}${T}${T}${T}api_token {env.${VARIABLE_JETON_POWERDNS}}`,
    `${T}${T}${T}}`,
    ...base.slice(fin),
  ];
}

/** CLI-02 : bloc d'un domaine d'amorçage. */
export function blocAmorcage(domaine: DomainePublic, amontApi: string, o: OptionsPasserelle): string {
  const hote = hoteAcces(domaine.domaine);
  return [
    `${hote} {`,
    `${T}tls {`,
    ...lignesTls(o),
    `${T}}`,
    `${T}encode zstd gzip`,
    `${T}header {`,
    `${T}${T}Strict-Transport-Security "max-age=31536000; includeSubDomains"`,
    `${T}${T}X-Content-Type-Options nosniff`,
    `${T}${T}-Server`,
    `${T}}`,
    ...lignesJournal(o),
    `${T}@ecriture not method GET HEAD`,
    `${T}handle @ecriture {`,
    `${T}${T}respond "Lecture seule" 405`,
    `${T}}`,
    // CLI-27 : fichier de liens d'application vérifiés (Android 12+), généré, jamais écrit à la main ; chemin exact.
    ...(o.acces?.androidLiens === undefined
      ? []
      : [
          `${T}@assetlinks path ${CHEMIN_ASSETLINKS}`,
          `${T}handle @assetlinks {`,
          `${T}${T}header Content-Type application/json`,
          `${T}${T}header Cache-Control "public, max-age=3600"`,
          `${T}${T}respond \`${assetLinks(o.acces.androidLiens)}\` 200`,
          `${T}}`,
        ]),
    // Chemin BRUT : le matcher `path_regexp` voit le chemin nettoyé (« /a/../b » → « /b ») alors que l'amont reçoit le brut.
    `${T}@public expression "{http.request.uri.path}.matches('${CHEMINS_AMORCAGE}')"`,
    `${T}handle @public {`,
    `${T}${T}rewrite * /api/v1/acces{uri}`,
    `${T}${T}reverse_proxy ${amontApi} {`,
    `${T}${T}${T}header_up Host ${hote}`,
    `${T}${T}${T}transport http {`,
    `${T}${T}${T}${T}dial_timeout 5s`,
    `${T}${T}${T}${T}response_header_timeout 15s`,
    `${T}${T}${T}}`,
    `${T}${T}}`,
    `${T}}`,
    `${T}handle {`,
    `${T}${T}respond "Introuvable" 404`,
    `${T}}`,
    `}`,
  ].join('\n');
}

/** E-01 §6 : l'apex du domaine de contenus (et `c.<domaine>`) ne sert rien. */
export function blocApex(domaine: DomainePublic, o: OptionsPasserelle): string {
  return [
    `${domaine.domaine}, ${ETIQUETTE_ORIGINES}.${domaine.domaine} {`,
    `${T}tls {`,
    ...lignesTls(o),
    `${T}}`,
    `${T}header Strict-Transport-Security "${HSTS_CONTENUS}"`,
    `${T}respond "" 404`,
    `}`,
  ].join('\n');
}

function routeOrigine(
  r: RoutePasserelle,
  n: NiveauxWaf | null,
  hote: string,
  generation: number,
  o: OptionsPasserelle,
): string[] {
  const m = `@${nomZoneLimitation(hote)}`;
  const entete = (x: string): string => `${T}${T}${T}${x}`;
  const lignes = [`${T}${T}${m} host ${hote}`, `${T}${T}route ${m} {`];
  if (n === null) {
    // ADM-08 : locataire suspendu — la page d'information fixe, aucun amont joint.
    lignes.push(
      entete(`header Content-Security-Policy "default-src 'none'"`),
      entete('header Cache-Control no-store'),
      entete(`header Content-Type "text/html; charset=utf-8"`),
      entete(`respond "${PAGE_SUSPENSION}" ${String(STATUT_SUSPENSION)}`),
      `${T}${T}}`,
    );
    return lignes;
  }
  lignes.push(
    entete('request_body {'),
    entete(`${T}max_size ${String(r.corpsMaxOctets)}`),
    entete('}'),
    // E-01 §5 : la CSP du locataire est conservée ; celle d'un site statique est celle de la plateforme (APP-18).
    ...(r.hoteAmont !== undefined ? [entete(`header Content-Security-Policy "${CSP_SITE_STATIQUE}"`)] : []),
    ...interieurRoute(r, n, o, `${T}${T}${T}`, hote, {
      hote: r.hoteAmont ?? r.nom,
      enTetesHaut: [`header_up Forwarded "host=${hote};proto=https"`, ...enTetesTemoinsHaut()],
      enTetesBas: [
        'header_down -Service-Worker-Allowed',
        'header_down -Alt-Svc',
        ...enTetesTemoinsBas(),
        `header_down Location "^https?://${echapperRegex(r.nom)}(:\\d+)?(/|$)" "https://${hote}$2"`,
      ],
    }),
    `${T}${T}}`,
  );
  return lignes;
}

function blocContenus(
  d: DomainePublic,
  origines: readonly { route: RoutePasserelle; niveaux: NiveauxWaf | null; hote: string; generation: number }[],
  o: OptionsPasserelle,
  urlPowerDns: string | undefined,
): string {
  return [
    `*.${ETIQUETTE_ORIGINES}.${d.domaine} {`,
    `${T}tls {`,
    ...lignesTlsGenerique(o, urlPowerDns),
    `${T}}`,
    `${T}encode zstd gzip`,
    `${T}header {`,
    `${T}${T}Strict-Transport-Security "${HSTS_CONTENUS}"`,
    `${T}${T}X-Content-Type-Options nosniff`,
    `${T}${T}-Alt-Svc`,
    `${T}${T}?Referrer-Policy strict-origin-when-cross-origin`,
    `${T}${T}?X-Frame-Options SAMEORIGIN`,
    `${T}${T}-Server`,
    `${T}}`,
    ...lignesJournal(o),
    `${T}route {`,
    // INV-09, CLI-21 : la sonde de joignabilité de la page d'amorçage ; un hôte réservé, jamais un nom de site.
    `${T}${T}@sonde host ${hoteSonde(d.domaine)}`,
    `${T}${T}header @sonde Cache-Control no-store`,
    `${T}${T}respond @sonde 204`,
    ...origines.flatMap((x) => routeOrigine(x.route, x.niveaux, x.hote, x.generation, o)),
    `${T}${T}respond "" 404`,
    `${T}}`,
    `}`,
  ].join('\n');
}

export interface SiteRelaye {
  readonly route: RoutePasserelle;
  /** Niveaux du pare-feu ; null pour un site suspendu (page d'information, aucun amont). */
  readonly niveaux: NiveauxWaf | null;
}

/**
 * Blocs de l'accès : amorçage, contenus par domaine, apex. Un domaine PERDU n'est jamais généré ; chaque nom qui n'a pas
 * d'origine est signalé (anomalie), jamais écarté en silence.
 */
export function genererBlocsAcces(
  sites: readonly SiteRelaye[],
  o: OptionsPasserelle,
): { blocs: string[]; anomalies: string[] } {
  const a = o.acces;
  const anomalies: string[] = [];
  if (a?.configuration === undefined || a.extensionsDeclarees === undefined) return { blocs: [], anomalies };
  const blocs: string[] = [];
  const alignees = o.extensionsAlignees ?? new Set<string>();
  if (a.urlPowerDns !== undefined && !URL_API.test(a.urlPowerDns)) throw new Error('URL PowerDNS invalide');
  const amorcage = domainesActifs(a.configuration, 'amorcage');
  if (amorcage.length > 0) {
    if (a.amontApi === undefined || !AMONT.test(a.amontApi))
      anomalies.push('accès : amont de l’API absent ou invalide, aucun domaine d’amorçage servi');
    else for (const d of amorcage) blocs.push(blocAmorcage(d, a.amontApi, o));
  }
  for (const d of domainesActifs(a.configuration, 'contenus', 'contenus_secours', 'contenus_alignees')) {
    const vus = new Set<string>();
    const origines: { route: RoutePasserelle; niveaux: NiveauxWaf | null; hote: string; generation: number }[] = [];
    for (const s of sites) {
      const nom = analyserNomAcces(s.route.nom, a.extensionsDeclarees);
      if (!estNomAcces(nom)) continue;
      if (!rolesContenusPour(nom.extension, alignees).includes(d.role)) continue;
      const generation = a.generations?.get(nomEnregistre(nom.nom));
      if (generation === undefined) {
        anomalies.push(`${nom.nom} : génération inconnue au registre, aucune origine N0 sous ${d.domaine}`);
        continue;
      }
      const hote = hoteOrigineN0(nom.nom, generation, d.domaine, a.extensionsDeclarees);
      if (hote === null || vus.has(hote)) {
        anomalies.push(`${nom.nom} : origine N0 impossible ou en double sous ${d.domaine}`);
        continue;
      }
      vus.add(hote);
      origines.push({ route: s.route, niveaux: s.niveaux, hote, generation });
    }
    origines.sort((x, y) => (x.hote < y.hote ? -1 : x.hote > y.hote ? 1 : 0));
    blocs.push(blocContenus(d, origines, o, a.urlPowerDns), blocApex(d, o));
  }
  return { blocs, anomalies };
}
