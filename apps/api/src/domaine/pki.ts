import { X509Certificate } from 'node:crypto';
import type pg from 'pg';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import { creerExtension, type Extension } from './extensions.js';
import type { Contexte } from './organisations.js';

/**
 * T2-04 — autorités de certification (E-18, PKI-01, PKI-05, PKI-06, PKI-10, D38).
 *
 * Ce module ne fabrique AUCUNE clé et ne signe rien : il décrit la contrainte de noms que doivent porter la racine
 * et chaque intermédiaire, la relit dans un certificat réel (DER), décide si une extension y entre, évalue les
 * échéances et planifie les renouvellements. La signature se fait hors de ce code (infra/pki, step-ca, ADR-11).
 */

/** Contrainte de noms RFC 5280 §4.2.1.10 telle que lue dans un certificat ou telle que voulue (E-18 §1). */
export interface ContrainteNoms {
  readonly critique: boolean;
  readonly dnsPermis: readonly string[];
  readonly dnsExclus: readonly string[];
  /** Plages IPv4 permises (CIDR) ; vide = aucune adresse permise. */
  readonly ipPermises: readonly string[];
  readonly ipExclues: readonly string[];
  readonly courrielPermis: readonly string[];
  readonly courrielExclus: readonly string[];
  readonly uriPermis: readonly string[];
  readonly uriExclus: readonly string[];
}

/**
 * Sous-arbre permis qui ne peut contenir aucun nom réel (« invalid » : TLD réservé, RFC 2606/6761). Les vérificateurs
 * n'appliquent pas tous un `excluded` « . » (OpenSSL l'ignore, Go le refuse : constaté au prototype T0-07) ; fermer le
 * type par un sous-arbre PERMIS inutilisable est la forme qu'ils appliquent tous.
 */
export const SOUS_ARBRE_FERME = 'invalid';

export interface OptionsContrainte {
  /** Extensions de la liste signée (D34), sans point, en minuscules. */
  readonly extensions: readonly string[];
  /** Noms de la chaîne de grappe (« internal », E-18) : à fournir par l'appelant, jamais déduits. */
  readonly internes?: readonly string[];
  /** Plages IPv4 internes déclarées (CIDR), pour l'intermédiaire de grappe SEULEMENT ; sinon toute adresse est exclue. */
  readonly plagesInternes?: readonly string[];
}

const ETIQUETTE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const CIDR_V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;

/** Contrainte voulue (E-18 §1) : extensions permises, toute adresse IP exclue, courriels et URI fermés, critique. */
export function construireContrainte(o: OptionsContrainte): ContrainteNoms {
  const dns = [...new Set([...o.extensions, ...(o.internes ?? [])])];
  if (dns.length === 0) throw new Error('aucune extension : une contrainte vide ne limiterait rien');
  for (const d of dns) if (!ETIQUETTE.test(d)) throw new Error(`extension invalide : ${d}`);
  const plages = o.plagesInternes ?? [];
  for (const p of plages) if (!plageV4Valide(p)) throw new Error(`plage interne invalide : ${p}`);
  return {
    critique: true,
    dnsPermis: dns,
    dnsExclus: [],
    ipPermises: plages,
    // Avec des plages permises, tout le reste est déjà refusé (un type permis restreint) ; sinon exclusion totale.
    ipExclues: plages.length === 0 ? ['0.0.0.0/0', '::/0'] : [],
    courrielPermis: [SOUS_ARBRE_FERME],
    courrielExclus: [],
    uriPermis: [SOUS_ARBRE_FERME],
    uriExclus: [],
  };
}

function plageV4Valide(p: string): boolean {
  const m = CIDR_V4.exec(p);
  if (m === null) return false;
  return m.slice(1, 5).every((o) => Number(o) <= 255) && Number(m[5]) <= 32;
}

function masqueV4(prefixe: number): string {
  const n = prefixe === 0 ? 0 : (0xffffffff << (32 - prefixe)) >>> 0;
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/** Valeur de `nameConstraints` pour `openssl req/x509 -addext` (syntaxe de l'OpenSSL du poste de cérémonie). */
export function versOpenssl(c: ContrainteNoms): string {
  const l: string[] = [c.critique ? 'critical' : ''].filter((x) => x !== '');
  const ip = (cidr: string): string => {
    if (cidr === '::/0') return 'IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0';
    const m = CIDR_V4.exec(cidr);
    if (m === null) throw new Error(`plage non prise en charge : ${cidr}`);
    return `IP:${m[1] ?? ''}.${m[2] ?? ''}.${m[3] ?? ''}.${m[4] ?? ''}/${masqueV4(Number(m[5]))}`;
  };
  for (const d of c.dnsPermis) l.push(`permitted;DNS:${d}`);
  for (const d of c.dnsExclus) l.push(`excluded;DNS:${d}`);
  for (const p of c.ipPermises) l.push(`permitted;${ip(p)}`);
  for (const p of c.ipExclues) l.push(`excluded;${ip(p)}`);
  for (const e of c.courrielPermis) l.push(`permitted;email:${e}`);
  for (const e of c.courrielExclus) l.push(`excluded;email:${e}`);
  for (const u of c.uriPermis) l.push(`permitted;URI:${u}`);
  for (const u of c.uriExclus) l.push(`excluded;URI:${u}`);
  return l.join(',');
}

// ───────────────────────── lecture DER de la contrainte d'un certificat réel ─────────────────────────

interface Der {
  readonly tag: number;
  readonly debut: number;
  readonly fin: number;
}

function lireDer(b: Buffer, pos: number): Der {
  const tag = b[pos];
  const l0 = b[pos + 1];
  if (tag === undefined || l0 === undefined) throw new Error('DER tronqué');
  let longueur = l0;
  let debut = pos + 2;
  if (l0 >= 0x80) {
    const n = l0 & 0x7f;
    if (n === 0 || n > 4) throw new Error('DER : longueur non prise en charge');
    longueur = 0;
    for (let i = 0; i < n; i++) longueur = longueur * 256 + (b[debut + i] ?? 0);
    debut += n;
  }
  if (debut + longueur > b.length) throw new Error('DER tronqué');
  return { tag, debut, fin: debut + longueur };
}

function enfants(b: Buffer, parent: Der): Der[] {
  const r: Der[] = [];
  for (let p = parent.debut; p < parent.fin;) {
    const e = lireDer(b, p);
    r.push(e);
    p = e.fin;
  }
  return r;
}

const OID_NAME_CONSTRAINTS = Buffer.from([0x55, 0x1d, 0x1e]);

function cidrV4(o: Buffer): string {
  const prefixe = [...o.subarray(4, 8)].reduce((n, x) => n + x.toString(2).replace(/0/g, '').length, 0);
  return `${[...o.subarray(0, 4)].join('.')}/${String(prefixe)}`;
}

/** Relit la contrainte de noms d'un certificat ; `undefined` si l'extension est absente. */
export function lireContrainte(cert: X509Certificate): ContrainteNoms | undefined {
  const b = cert.raw;
  const racine = lireDer(b, 0);
  const tbs = enfants(b, racine)[0];
  if (tbs === undefined) throw new Error('certificat illisible');
  const ext = enfants(b, tbs).find((e) => e.tag === 0xa3);
  if (ext === undefined) return undefined;
  const liste = enfants(b, ext)[0];
  if (liste === undefined) return undefined;
  for (const e of enfants(b, liste)) {
    const [oid, ...reste] = enfants(b, e);
    if (oid === undefined || !b.subarray(oid.debut, oid.fin).equals(OID_NAME_CONSTRAINTS)) continue;
    const critique = reste.length === 2 && b[(reste[0] as Der).debut] === 0xff;
    const octets = reste[reste.length - 1];
    if (octets === undefined) throw new Error('extension illisible');
    const nc = lireDer(b, octets.debut);
    const sortie = {
      dnsPermis: [] as string[],
      dnsExclus: [] as string[],
      ipPermises: [] as string[],
      ipExclues: [] as string[],
      courrielPermis: [] as string[],
      courrielExclus: [] as string[],
      uriPermis: [] as string[],
      uriExclus: [] as string[],
    };
    for (const arbre of enfants(b, nc)) {
      const permis = arbre.tag === 0xa0;
      for (const sous of enfants(b, arbre)) {
        const base = enfants(b, sous)[0];
        if (base === undefined) continue;
        const v = b.subarray(base.debut, base.fin);
        if (base.tag === 0x82) (permis ? sortie.dnsPermis : sortie.dnsExclus).push(v.toString('latin1'));
        else if (base.tag === 0x81) (permis ? sortie.courrielPermis : sortie.courrielExclus).push(v.toString('latin1'));
        else if (base.tag === 0x86) (permis ? sortie.uriPermis : sortie.uriExclus).push(v.toString('latin1'));
        else if (base.tag === 0x87 && v.length === 8) (permis ? sortie.ipPermises : sortie.ipExclues).push(cidrV4(v));
        else if (base.tag === 0x87 && v.length === 32)
          (permis ? sortie.ipPermises : sortie.ipExclues).push(v.subarray(16).every((x) => x === 0) ? '::/0' : 'v6');
      }
    }
    return { critique, ...sortie };
  }
  return undefined;
}

// ───────────────────────── PKI-01 : conformité d'une chaîne ─────────────────────────

export type RoleCertificat = 'racine' | 'intermediaire' | 'site';

export function roleDe(cert: X509Certificate): RoleCertificat {
  if (!cert.ca) return 'site';
  return cert.subject === cert.issuer ? 'racine' : 'intermediaire';
}

/** Manquements d'une autorité à PKI-01 / E-18 §1 ; vide = conforme. */
export function manquementsContrainte(c: ContrainteNoms | undefined): string[] {
  if (c === undefined) return ['aucune contrainte de noms'];
  const m: string[] = [];
  if (!c.critique) m.push('contrainte non critique');
  if (c.dnsPermis.length === 0) m.push('aucun nom DNS permis (tous les noms seraient permis)');
  if (c.dnsPermis.some((d) => d === '' || d === '.')) m.push('sous-arbre DNS vide : tout est permis');
  // Toute adresse IP doit être refusée : exclusion totale, ou plages permises (un type permis restreint).
  const ipFermee = c.ipPermises.length > 0 || (c.ipExclues.includes('0.0.0.0/0') && c.ipExclues.includes('::/0'));
  if (!ipFermee) m.push('adresses IP non fermées (0.0.0.0/0 et ::/0 doivent être exclues)');
  if (c.ipPermises.length > 0 && !c.ipPermises.every((p) => plageV4Valide(p)))
    m.push('plage IP permise non IPv4 : non prise en charge');
  if (!c.courrielPermis.includes(SOUS_ARBRE_FERME) || c.courrielPermis.length !== 1)
    m.push('adresses électroniques non fermées');
  if (!c.uriPermis.includes(SOUS_ARBRE_FERME) || c.uriPermis.length !== 1) m.push('URI non fermés');
  return m;
}

export interface Manquement {
  readonly sujet: string;
  readonly role: RoleCertificat;
  readonly raisons: readonly string[];
}

/** PKI-01 : la racine ET chaque intermédiaire portent une contrainte conforme. */
export function controlerChaine(chaine: readonly X509Certificate[]): Manquement[] {
  return chaine
    .map((c) => ({ c, role: roleDe(c) }))
    .filter((x) => x.role !== 'site')
    .map(({ c, role }) => ({ sujet: c.subject, role, raisons: manquementsContrainte(lireContrainte(c)) }))
    .filter((x) => x.raisons.length > 0);
}

// ───────────────────────── PKI-06 : ajout d'une extension ─────────────────────────

/** RFC 5280 : un nom est dans un sous-arbre s'il s'obtient en ajoutant zéro étiquette ou plus à gauche. */
const dansSousArbreDns = (nom: string, base: string): boolean => nom === base || nom.endsWith(`.${base}`);

export function nomPermis(c: ContrainteNoms, nom: string): boolean {
  const n = nom.toLowerCase();
  if (c.dnsExclus.some((b) => dansSousArbreDns(n, b))) return false;
  return c.dnsPermis.length === 0 || c.dnsPermis.some((b) => dansSousArbreDns(n, b));
}

export interface RefusActivation {
  readonly sujet: string;
  readonly role: RoleCertificat;
  readonly raison: string;
}

/**
 * PKI-06 : une extension ne s'active que si CHAQUE autorité de la chaîne publiée la permet. Sinon une nouvelle chaîne
 * (nouvel intermédiaire, jamais une nouvelle racine : E-18 §4) doit être publiée d'abord. Une autorité sans
 * contrainte conforme refuse aussi (PKI-01) : une chaîne non contrainte ne prouve rien.
 */
export function refusActivationExtension(extension: string, chaine: readonly X509Certificate[]): RefusActivation[] {
  const autorites = chaine.filter((c) => roleDe(c) !== 'site');
  if (!autorites.some((c) => roleDe(c) === 'racine'))
    return [{ sujet: '(chaîne)', role: 'racine', raison: 'chaîne sans racine' }];
  const refus: RefusActivation[] = [];
  for (const c of autorites) {
    const k = lireContrainte(c);
    const role = roleDe(c);
    const defauts = manquementsContrainte(k);
    if (k === undefined || defauts.length > 0) {
      refus.push({ sujet: c.subject, role, raison: defauts.join(' ; ') });
    } else if (!nomPermis(k, extension.toLowerCase())) {
      refus.push({ sujet: c.subject, role, raison: `extension « ${extension} » hors de la contrainte de noms` });
    }
  }
  return refus;
}

/**
 * Lit une chaîne publiée donnée en PEM (un certificat par entrée, ou un lot d'entrées). Refuse toute clé privée
 * (ENG-10) et toute entrée sans certificat : une chaîne illisible ne doit jamais passer pour une chaîne vide.
 */
export function lireChainePem(pems: readonly string[]): X509Certificate[] {
  const certs: X509Certificate[] = [];
  for (const pem of pems) {
    if (/PRIVATE KEY-----/.test(pem)) throw new Error('chaîne publiée : une clé privée ne doit jamais y figurer');
    const blocs = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    if (blocs === null) throw new Error('chaîne publiée : aucun certificat PEM');
    for (const b of blocs) certs.push(new X509Certificate(b));
  }
  return certs;
}

/**
 * Voie de création d'extension sous contrainte : refus 422 `EXTENSION_CHAIN_REQUIRED` tant que la chaîne publiée ne
 * couvre pas l'extension, puis création par l'unique voie existante (`creerExtension`, D34 inchangée).
 * `chaine` = chaîne actuellement publiée aux clients (PEM de la racine et des intermédiaires actifs).
 */
export async function creerExtensionSousContrainte(
  c: Client,
  x: Contexte,
  brute: string,
  creePar: string,
  chaine: readonly X509Certificate[],
): Promise<Extension> {
  const nom = brute.trim().toLowerCase().replace(/^\./, '');
  const refus = refusActivationExtension(nom, chaine);
  if (refus.length > 0)
    throw new ErreurMetier(
      'EXTENSION_CHAIN_REQUIRED',
      422,
      'extension non couverte par la chaîne publiée : publier d’abord un nouvel intermédiaire (PKI-06)',
      refus.map((r) => ({ chemin: r.sujet, code: 'NAME_CONSTRAINT', message: r.raison })),
    );
  return creerExtension(c, x, brute, creePar);
}

// ───────────────────────── PKI-05 : alertes d'expiration ─────────────────────────

const JOUR_MS = 86_400_000;

/**
 * PKI-05 (TDR l. 1141) : « expire sous 10 jours » pour un site, « sous 180 jours » pour un intermédiaire ; E-18 §4 y
 * ajoute la racine (180 jours). Comparaison STRICTE : à exactement le seuil, pas encore d'alerte.
 */
export const SEUILS_ALERTE_JOURS: Readonly<Record<RoleCertificat, number>> = {
  site: 10,
  intermediaire: 180,
  racine: 180,
};

export interface EtatEcheance {
  readonly sujet: string;
  readonly role: RoleCertificat;
  readonly empreinte: string;
  readonly finValidite: Date;
  readonly restantMs: number;
  readonly etat: 'ok' | 'alerte' | 'expire';
}

export function evaluerEcheance(
  cert: X509Certificate,
  maintenant: Date,
  seuils: Readonly<Record<RoleCertificat, number>> = SEUILS_ALERTE_JOURS,
): EtatEcheance {
  const role = roleDe(cert);
  const fin = new Date(cert.validTo);
  const restantMs = fin.getTime() - maintenant.getTime();
  const etat = restantMs <= 0 ? 'expire' : restantMs < seuils[role] * JOUR_MS ? 'alerte' : 'ok';
  return { sujet: cert.subject, role, empreinte: cert.fingerprint256, finValidite: fin, restantMs, etat };
}

export type EmettreAlerte = (niveau: 'alerte' | 'erreur', message: string, champs: Record<string, unknown>) => void;

/** Évalue l'inventaire et émet une alerte par certificat en dessous de son seuil (`erreur` si déjà expiré). */
export function alerterEcheances(
  inventaire: readonly X509Certificate[],
  maintenant: Date,
  emettre: EmettreAlerte,
  seuils: Readonly<Record<RoleCertificat, number>> = SEUILS_ALERTE_JOURS,
): EtatEcheance[] {
  const etats = inventaire.map((c) => evaluerEcheance(c, maintenant, seuils));
  for (const e of etats) {
    if (e.etat === 'ok') continue;
    emettre(
      e.etat === 'expire' ? 'erreur' : 'alerte',
      `certificat ${e.role} ${e.etat === 'expire' ? 'expiré' : 'proche de l’expiration'}`,
      {
        sujet: e.sujet,
        role: e.role,
        finValidite: e.finValidite.toISOString(),
        seuilJours: seuils[e.role],
        empreinte: e.empreinte,
      },
    );
  }
  return etats;
}

// ───────────────────────── PKI-10 : renouvellement en région isolée ─────────────────────────

export const METHODES_LOCALES: readonly string[] = ['http-01', 'tls-alpn-01'];

interface ProvisionneurAcme {
  readonly type?: unknown;
  readonly challenges?: unknown;
}

/**
 * PKI-10 / E-18 §3 : lit la configuration step-ca d'une région et refuse ce qui rendrait le renouvellement
 * dépendant d'ailleurs : intermédiaire propre à la région, provisionneur ACME présent, validations limitées à
 * `http-01` / `tls-alpn-01` (aucun `dns-01` : il demanderait le DNS d'une autre région), aucune URL hors région
 * (`dnsNames` de la CA : la région isolée n'atteint pas la région mère). Renvoie les manquements.
 */
export function controlerConfigurationRegionale(ca: unknown, hotesRegion: readonly string[]): string[] {
  const m: string[] = [];
  const cfg = ca as {
    root?: unknown;
    crt?: unknown;
    key?: unknown;
    dnsNames?: unknown;
    authority?: { provisioners?: unknown };
  };
  if (typeof cfg.crt !== 'string' || typeof cfg.key !== 'string')
    m.push('intermédiaire (crt, key) absent de la région');
  const noms = Array.isArray(cfg.dnsNames) ? (cfg.dnsNames as unknown[]) : [];
  if (noms.length === 0 || !noms.every((n) => typeof n === 'string' && hotesRegion.includes(n)))
    m.push("dnsNames de l'autorité hors de la région");
  const provs = Array.isArray(cfg.authority?.provisioners) ? (cfg.authority.provisioners as ProvisionneurAcme[]) : [];
  const acme = provs.filter((p) => p.type === 'ACME');
  if (acme.length === 0) m.push('aucun provisionneur ACME');
  for (const p of acme) {
    const ch = Array.isArray(p.challenges) ? (p.challenges as unknown[]) : undefined;
    if (ch === undefined) m.push('validations ACME non limitées (champ challenges absent)');
    else if (ch.length === 0 || !ch.every((c) => typeof c === 'string' && METHODES_LOCALES.includes(c)))
      m.push(`validation ACME non locale : ${ch.join(',')}`);
  }
  return m;
}

// ───────────────────────── D38 : renouvellement au changement de génération ─────────────────────────

export interface CertificatEmis {
  readonly numeroSerie: string;
  /** Nom complet (« boutique.bni ») couvert par le certificat de site. */
  readonly nom: string;
  /** Génération du nom (noms.generation, E-15) à l'émission. */
  readonly generation: number;
}

export interface PlanRenouvellementGeneration {
  readonly aRenouveler: readonly string[];
  readonly noms: readonly string[];
}

/**
 * D38 (E-15 §1) : chaque changement de détenteur incrémente la génération du nom ; tout certificat émis sous une
 * génération antérieure doit être remplacé (nouvelle clé, nouvelle émission) et son numéro de série inscrit à la liste
 * de révocation diffusée (E-18 §2). `generations` = noms.generation lue en base (nom complet → génération).
 */
export function planRenouvellementGeneration(
  emis: readonly CertificatEmis[],
  generations: ReadonlyMap<string, number>,
): PlanRenouvellementGeneration {
  const perimes = emis.filter((e) => (generations.get(e.nom) ?? e.generation) > e.generation);
  return { aRenouveler: perimes.map((e) => e.numeroSerie), noms: [...new Set(perimes.map((e) => e.nom))].sort() };
}

/** Génération courante de chaque nom actif, pour `planRenouvellementGeneration` (lecture seule). */
export async function lireGenerations(c: Client | pg.Pool): Promise<Map<string, number>> {
  const r = await c.query<{ nom: string; generation: string }>(
    `SELECT n.etiquette || '.' || e.nom AS nom, n.generation::text AS generation
       FROM noms n JOIN extensions e ON e.id = n.extension_id`,
  );
  return new Map(r.rows.map((l) => [l.nom, Number(l.generation)]));
}
