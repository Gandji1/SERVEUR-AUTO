/**
 * T2-02 — contenu des zones servies, calculé depuis le registre (§9.5 : registre → réconciliateur → primaire
 * masqué). Fonctions pures : le même calcul à l'essai, au réconciliateur et au panneau (INV-05). Aucune
 * valeur n'entre dans une zone ou un script sans avoir été validée ici : un enregistrement Lua est du CODE
 * exécuté par le serveur de noms.
 */
import { isIP } from 'node:net';

/** DNS-13 : durée de vie des enregistrements de passerelle. */
export const TTL_PASSERELLE_S = 60;
/** DNS-15 corrigé par E-23 : expiration des zones secondaires de 60 jours (≥ 2 × l'autonomie visée, INV-08). */
export const EXPIRATION_SECONDAIRE_S = 60 * 86_400;
/** DNS-15 : divergence des numéros de série tolérée avant alerte. */
export const DIVERGENCE_SERIES_MAX_S = 300;
/** Port vérifié par les contrôles de santé des passerelles (HTTPS, §5.4). */
export const PORT_SANTE_PASSERELLE = 443;

/** États d'un nom qui résolvent vers les enregistrements du titulaire (§9.3). */
export const ETATS_RESOLUS: ReadonlySet<string> = new Set([
  'ACTIF',
  'EXPIRATION_PROCHE',
  'GRACE',
  'TRANSFERT_EN_ATTENTE',
]);
/** États qui résolvent vers la page d'information de la plateforme (§9.3 : « Suspendu : page d'information »). */
const ETATS_INFORMATION = new Set(['SUSPENDU', 'GRACE_SUSPENDUE']);

export interface Enregistrement {
  readonly name: string;
  readonly type: string;
  readonly ttl: number;
  readonly records: readonly { readonly content: string }[];
}

export interface RegionPasserelles {
  readonly nom: string;
  /** DNS-14 : réseaux locaux des usagers de la région ; ils reçoivent les adresses LOCALES. */
  readonly reseauxLocaux: readonly string[];
  /** DNS-13 : préfixes des clients rattachés à la région, orientés vers elle en premier. */
  readonly reseauxProches: readonly string[];
  readonly adressesLocales: readonly string[];
  readonly adressesPubliques: readonly string[];
}

const ETIQUETTE = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?)$/;

/** Nom de domaine absolu (point final), validé étiquette par étiquette. */
export function absolu(nom: string): string {
  const n = nom.toLowerCase().replace(/\.$/, '');
  if (n.length === 0 || n.length > 253 || !n.split('.').every((e) => ETIQUETTE.test(e)))
    throw new Error(`nom de domaine invalide : ${JSON.stringify(nom)}`);
  return `${n}.`;
}

function adresse(a: string): string {
  if (isIP(a) === 0) throw new Error(`adresse invalide : ${JSON.stringify(a)}`);
  return a;
}

function reseau(r: string): string {
  const [ip, masque, reste] = r.split('/');
  const famille = isIP(ip ?? '');
  const m = Number(masque);
  if (reste !== undefined || famille === 0 || !/^\d{1,3}$/.test(masque ?? '') || m > (famille === 4 ? 32 : 128))
    throw new Error(`réseau invalide : ${JSON.stringify(r)}`);
  return r;
}

/** Options des contrôles de santé : identiques partout, car PowerDNS identifie un contrôle par adresse, port et options. */
const OPTIONS_SANTE = "local o={selector='all',backupSelector='all'}";

const lua = (xs: readonly string[]): string => `{${xs.map((x) => `'${x}'`).join(',')}}`;

/**
 * DNS-13 et DNS-14 : enregistrement Lua d'un nom servi par les passerelles. Chaque passerelle est vérifiée
 * (port HTTPS) ; une passerelle défaillante est écartée, puis une RÉGION défaillante (ensemble suivant). Le
 * client du réseau local d'une région reçoit d'abord les adresses locales (DNS-14, INV-08) ; un client
 * rattaché à une région est orienté vers elle (région proche) ; les autres suivent l'ordre déclaré.
 */
export function enregistrementPasserelle(regions: readonly RegionPasserelles[], famille: 4 | 6): string {
  if (regions.length === 0) throw new Error('aucune région de passerelles');
  const de = (xs: readonly string[]): string[] => xs.map(adresse).filter((a) => isIP(a) === famille);
  const publiques = regions.map((r) => de(r.adressesPubliques)).filter((xs) => xs.length > 0);
  if (publiques.length === 0) throw new Error(`aucune adresse publique IPv${String(famille)}`);
  const ensembles = (premiers: readonly (readonly string[])[], region: number): string => {
    const ordre = [regions[region], ...regions.filter((_, i) => i !== region)].map((r) =>
      de(r?.adressesPubliques ?? []),
    );
    return `{${[...premiers, ...ordre]
      .filter((xs) => xs.length > 0)
      .map(lua)
      .join(',')}}`;
  };
  const p = PORT_SANTE_PASSERELLE;
  const lignes = [`;${OPTIONS_SANTE}`];
  regions.forEach((r, i) => {
    const locales = de(r.adressesLocales);
    if (r.reseauxLocaux.length > 0 && locales.length > 0)
      lignes.push(
        `if netmask(${lua(r.reseauxLocaux.map(reseau))}) then return ifportup(${String(p)},${ensembles([locales], i)},o) end`,
      );
  });
  regions.forEach((r, i) => {
    if (r.reseauxProches.length > 0)
      lignes.push(
        `if netmask(${lua(r.reseauxProches.map(reseau))}) then return ifportup(${String(p)},${ensembles([], i)},o) end`,
      );
  });
  lignes.push(`return ifportup(${String(p)},${ensembles([], 0)},o)`);
  return lignes.join(' ');
}

/**
 * Zone interne de santé (DNS-13, DNS-14). PowerDNS n'enregistre le contrôle d'une passerelle qu'à la PREMIÈRE
 * question qui la cite, sur CHAQUE secondaire, et la tient pour défaillante tant que ce contrôle n'a pas abouti
 * (constaté sur PowerDNS 5.1.7) : sans amorçage, un client local reçoit les adresses publiques, ou une seule
 * passerelle, pendant la durée de vie de la réponse (60 s). Les frontaux dnsdist interrogent ce nom chaque
 * seconde sur chaque secondaire (`checkName`) : tous les contrôles y sont enregistrés dès le démarrage et ne
 * expirent jamais. Mêmes port et options que les enregistrements de passerelle (même contrôle chez PowerDNS) ;
 * la réponse est une constante, pour ne rien révéler des adresses. Zone en `.invalid` : jamais servie aux
 * clients (refusée par les frontaux, hors des zones souveraines et d'amorçage).
 */
export const ZONE_SANTE = 'sante-passerelles.invalid.';

export function zoneSante(p: ParametresZone): Enregistrement[] {
  const toutes = [...new Set(p.regions.flatMap((r) => [...r.adressesLocales, ...r.adressesPubliques]).map(adresse))];
  if (toutes.length === 0) throw new Error('aucune adresse de passerelle');
  const controles = [4, 6]
    .map((f) => toutes.filter((a) => isIP(a) === f))
    .filter((xs) => xs.length > 0)
    .map((xs) => `ifportup(${String(PORT_SANTE_PASSERELLE)},{${lua(xs)}},o)`);
  return [
    {
      name: ZONE_SANTE,
      type: 'LUA',
      ttl: 1,
      records: [{ content: `A ";${OPTIONS_SANTE} ${controles.join(' ')} return '127.0.0.1'"` }],
    },
    { name: ZONE_SANTE, type: 'NS', ttl: 3600, records: p.serveursNoms.map((n) => ({ content: absolu(n) })) },
    { name: ZONE_SANTE, type: 'SOA', ttl: 3600, records: [{ content: soa(p) }] },
  ];
}

/** Rubriques d'un nom publiées par la plateforme (« SOA et NS sont gérés par la plateforme », DNS-08). */
export interface ParametresZone {
  readonly serveursNoms: readonly string[];
  readonly responsable: string;
  readonly regions: readonly RegionPasserelles[];
}

/**
 * SOA d'une zone. Le numéro de série est tenu par le primaire (incrément à chaque modification) : le contenu
 * voulu le laisse à 0 et la comparaison l’ignore. Expiration de 60 jours (DNS-15, E-23) : un secondaire isolé
 * continue de servir.
 */
export function soa(p: ParametresZone, serie = 0): string {
  const ns = absolu(p.serveursNoms[0] ?? '');
  return `${ns} ${absolu(p.responsable)} ${String(serie)} 300 60 ${String(EXPIRATION_SECONDAIRE_S)} 60`;
}

/** Contenu d'un SOA sans son numéro de série : seule différence qui ne justifie pas une écriture. */
export function soaSansSerie(contenu: string): string {
  const c = contenu.split(/\s+/);
  return [...c.slice(0, 2), ...c.slice(3)].join(' ');
}

export interface NomRegistre {
  readonly etiquette: string;
  readonly etat: string;
  /** Organisation titulaire (E-15 : un CNAME ne vise qu'un nom de la même organisation). */
  readonly titulaire: string | null;
  readonly enregistrements: readonly {
    readonly sousDomaine: string;
    readonly type: 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT';
    readonly valeur: string;
    readonly priorite: number | null;
    readonly ttl: number;
  }[];
}

/**
 * TXT sous la forme CANONIQUE de PowerDNS, pour qu'une zone relue soit identique à la zone voulue (sinon le
 * réconciliateur réécrirait à chaque passage) : chaînes d'au plus 255 octets, octets hors ASCII imprimable
 * notés \DDD. PowerDNS 5.1.7 ne sait pas restituer un guillemet ni une barre oblique inverse dans un TXT
 * (constaté : l'API refuse le premier et rend le second sans échappement) : ces valeurs sont écartées.
 */
function texte(v: string): string {
  if (/["\\]/.test(v)) throw new Error('guillemet ou barre oblique inverse non représentable dans un TXT');
  const o = Buffer.from(v, 'utf8');
  const morceaux: string[] = [];
  for (let i = 0; i < o.length; i += 255)
    morceaux.push(
      [...o.subarray(i, i + 255)]
        .map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : `\\${String(b).padStart(3, '0')}`))
        .join(''),
    );
  return morceaux.map((m) => `"${m}"`).join(' ');
}

/** IPv6 sous forme canonique (RFC 5952), celle que rend PowerDNS. */
function ipv6(a: string): string {
  if (isIP(a) !== 6) throw new Error(`adresse IPv6 invalide : ${JSON.stringify(a)}`);
  return new URL(`http://[${a}]/`).hostname.slice(1, -1);
}

function contenu(e: NomRegistre['enregistrements'][number]): string {
  switch (e.type) {
    case 'A':
      if (isIP(e.valeur) !== 4) throw new Error('adresse IPv4 invalide');
      return e.valeur;
    case 'AAAA':
      return ipv6(e.valeur);
    case 'CNAME':
      return absolu(e.valeur);
    case 'MX':
      return `${String(e.priorite ?? 0)} ${absolu(e.valeur)}`;
    case 'TXT':
      return texte(e.valeur);
  }
}

/**
 * Zone d'une extension : SOA, NS, puis les noms du registre (§9.3, E-14, E-15).
 *
 * - L'apex de tout nom publié est géré par la PLATEFORME (E-14) : il reçoit l'enregistrement de passerelle ;
 *   un A ou AAAA de titulaire à l'apex est écarté. De même pour tout nom lié à une application (`heberges`).
 * - Un nom suspendu ne résout que vers la page d'information ; les autres états hors §9.3 ne résolvent pas.
 * - Un CNAME n'est publié que si sa cible est un nom publié de la MÊME organisation (`titulaires` : apex →
 *   titulaire, toutes extensions) : il est désactivé dès que la cible change d'état ou de détenteur (E-15).
 * - Un enregistrement que le serveur de noms ne peut pas représenter est écarté avec son motif : la donnée
 *   d'UN titulaire ne bloque jamais toute la zone.
 */
export function zoneExtension(
  extension: string,
  noms: readonly NomRegistre[],
  heberges: ReadonlySet<string>,
  p: ParametresZone,
  titulaires: ReadonlyMap<string, string> = new Map(),
): { readonly zone: string; readonly rrsets: Enregistrement[]; readonly ecartes: string[] } {
  const zone = absolu(extension);
  const groupes = new Map<string, { name: string; type: string; ttl: number; records: { content: string }[] }>();
  const ajouter = (name: string, type: string, ttl: number, c: string): void => {
    const cle = `${name} ${type}`;
    const g = groupes.get(cle) ?? { name, type, ttl, records: [] };
    // Un ensemble porte une seule durée de vie : la plus courte, pour ne jamais retenir une valeur trop longtemps.
    g.ttl = Math.min(g.ttl, ttl);
    if (!g.records.some((r) => r.content === c)) g.records.push({ content: c });
    groupes.set(cle, g);
  };
  const ecartes: string[] = [];
  ajouter(zone, 'SOA', 3600, soa(p));
  for (const ns of p.serveursNoms) ajouter(zone, 'NS', 3600, absolu(ns));
  const passerelle = (nom: string): void => {
    for (const famille of [4, 6] as const) {
      const avec = p.regions.some((r) => r.adressesPubliques.some((a) => isIP(a) === famille));
      if (avec)
        ajouter(
          nom,
          'LUA',
          TTL_PASSERELLE_S,
          `${famille === 4 ? 'A' : 'AAAA'} "${enregistrementPasserelle(p.regions, famille)}"`,
        );
    }
  };
  /** Titulaire du nom publié qui porte `cible` (le nom lui-même ou l'un de ses sous-domaines). */
  const titulaireDe = (cible: string): string | undefined => {
    const etiquettes = cible.split('.');
    for (let i = 0; i < etiquettes.length - 2; i++) {
      const t = titulaires.get(etiquettes.slice(i).join('.'));
      if (t !== undefined) return t;
    }
    return undefined;
  };
  for (const n of noms) {
    const apex = absolu(`${n.etiquette}.${extension}`);
    if (ETATS_INFORMATION.has(n.etat)) {
      passerelle(apex);
      continue;
    }
    if (!ETATS_RESOLUS.has(n.etat)) continue;
    passerelle(apex);
    for (const h of heberges) if (h !== apex && h.endsWith(`.${apex}`)) passerelle(h);
    for (const e of n.enregistrements) {
      const brut = e.sousDomaine === '' ? apex : `${e.sousDomaine}.${apex}`;
      if ((brut === apex || heberges.has(brut)) && (e.type === 'A' || e.type === 'AAAA')) {
        ecartes.push(`${brut} ${e.type} ${e.valeur} : adresse gérée par la plateforme (E-14)`);
        continue;
      }
      try {
        const c = contenu(e);
        if (e.type === 'CNAME' && (n.titulaire === null || titulaireDe(c) !== n.titulaire))
          throw new Error('CNAME désactivé : cible hors des noms publiés de l’organisation (E-15)');
        ajouter(absolu(brut), e.type, e.ttl, c);
      } catch (err) {
        ecartes.push(`${brut} ${e.type} ${e.valeur} : ${(err as Error).message}`);
      }
    }
  }
  const rrsets = [...groupes.values()].sort((a, b) => `${a.name} ${a.type}`.localeCompare(`${b.name} ${b.type}`));
  return { zone, rrsets, ecartes };
}

/** Écart entre une zone voulue et la zone servie : ensembles à remplacer et ensembles à supprimer. */
export function ecartZone(
  voulue: readonly Enregistrement[],
  servie: readonly Enregistrement[],
): { readonly remplacer: Enregistrement[]; readonly supprimer: { readonly name: string; readonly type: string }[] } {
  const cle = (r: { name: string; type: string }): string => `${r.name.toLowerCase()} ${r.type}`;
  const empreinte = (r: Enregistrement): string =>
    JSON.stringify([r.ttl, r.records.map((x) => (r.type === 'SOA' ? soaSansSerie(x.content) : x.content)).sort()]);
  const servis = new Map(servie.map((r) => [cle(r), r]));
  const voulus = new Set(voulue.map(cle));
  const remplacer = voulue.filter((r) => {
    const s = servis.get(cle(r));
    return s === undefined || empreinte(s) !== empreinte(r);
  });
  const supprimer = servie.filter((r) => !voulus.has(cle(r))).map((r) => ({ name: r.name, type: r.type }));
  return { remplacer, supprimer };
}

/** Le SOA voulu garde le numéro de série du SOA servi : seul le primaire l'avance. */
export function avecSerieServie(voulu: Enregistrement, servi: Enregistrement | undefined): Enregistrement {
  const serie = servi?.records[0]?.content.split(/\s+/)[2];
  if (voulu.type !== 'SOA' || serie === undefined) return voulu;
  return {
    ...voulu,
    records: voulu.records.map((r) => {
      const c = r.content.split(/\s+/);
      c[2] = serie;
      return { content: c.join(' ') };
    }),
  };
}

export interface SuiviSeries {
  readonly divergeDepuis: Date | null;
}

/**
 * DNS-15 : surveillance des numéros de série d'une zone sur le primaire et ses secondaires. Un serveur
 * injoignable (série `null`) compte comme divergent : un secondaire muet n'est pas à jour. L'alerte se lève
 * quand la divergence dure PLUS de 5 minutes ; une convergence remet le suivi à zéro.
 */
export function suivreSeries(
  precedent: SuiviSeries,
  series: ReadonlyMap<string, number | null>,
  maintenant: Date,
): { readonly suivi: SuiviSeries; readonly alerte: boolean; readonly enRetard: readonly string[] } {
  const valeurs = [...series.values()];
  const plusHaute = Math.max(...valeurs.map((v) => v ?? -1));
  const enRetard = [...series.entries()].filter(([, v]) => v === null || v < plusHaute).map(([k]) => k);
  if (enRetard.length === 0) return { suivi: { divergeDepuis: null }, alerte: false, enRetard };
  const depuis = precedent.divergeDepuis ?? maintenant;
  const alerte = maintenant.getTime() - depuis.getTime() > DIVERGENCE_SERIES_MAX_S * 1000;
  return { suivi: { divergeDepuis: depuis }, alerte, enRetard };
}

/** Point de résolution d'une région : un frontal dnsdist sur une passerelle (DNS-12). */
export interface PointResolution {
  readonly region: string;
  readonly passerelle: string;
  /** Adresse publique, connue une fois attribuée par l'opérateur. */
  readonly adresse?: string;
}

/**
 * DNS-12 : au moins deux points de résolution par région, sur des passerelles DISTINCTES. Rend la liste des
 * manquements (vide si conforme). `passerelles`, quand l'inventaire est rempli, doit contenir chaque
 * passerelle citée, dans la même région.
 */
export function controlerPointsResolution(
  regions: readonly string[],
  points: readonly PointResolution[],
  passerelles?: ReadonlyMap<string, string>,
): string[] {
  const manquements: string[] = [];
  for (const r of regions) {
    const ici = points.filter((p) => p.region === r);
    const distinctes = new Set(ici.map((p) => p.passerelle));
    if (distinctes.size < 2)
      manquements.push(`région ${r} : ${String(distinctes.size)} passerelle(s) distincte(s) de résolution, 2 exigées`);
  }
  for (const p of points) {
    if (p.adresse !== undefined) adresse(p.adresse);
    const quoi = `point ${p.passerelle}`;
    if (!regions.includes(p.region)) manquements.push(`${quoi} : région inconnue ${p.region}`);
    const region = passerelles?.get(p.passerelle);
    if (passerelles !== undefined && region === undefined)
      manquements.push(`${quoi} : passerelle absente de l'inventaire`);
    else if (region !== undefined && region !== p.region)
      manquements.push(`${quoi} : passerelle en région ${region}, pas ${p.region}`);
  }
  const adresses = points.flatMap((p) => (p.adresse === undefined ? [] : [p.adresse]));
  for (const a of new Set(adresses))
    if (adresses.filter((x) => x === a).length > 1) manquements.push(`adresse ${a} déclarée deux fois`);
  return manquements;
}

/** Les noms de zone que sert la plateforme : extensions actives du registre et zone d'amorçage. */
export function zonesServies(extensionsActives: readonly string[], zoneAmorcage: string): string[] {
  return [...new Set([...extensionsActives.map(absolu), absolu(zoneAmorcage)])].sort();
}
