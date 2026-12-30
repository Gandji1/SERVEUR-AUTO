/**
 * T2-05 — configuration des passerelles HTTPS (Caddy 2 + Coraza avec règles OWASP CRS : ADR-03, ADR-31),
 * GÉNÉRÉE depuis le registre (PKI-07). Fonctions pures : le même calcul à l'essai, à la génération et au panneau.
 *
 * - E-14 §1 : la route d'un site vient du registre seul. L'amont est une adresse IP littérale ; aucun nom n'est
 *   jamais résolu par la passerelle. Chaque valeur est validée avant d'entrer dans le fichier : la configuration est
 *   du CODE exécuté par la passerelle (un retour à la ligne ou une accolade y ouvrirait une directive).
 * - SEC-10 / E-10 §5 : le niveau 1 des règles CRS bloque dès la mise en ligne ; les niveaux supérieurs sont évalués
 *   et journalisés (détection) puis bloquent à J+14, sauf dérogation approuvée, datée et non révoquée.
 * - E-18 §3 : certificats par ACME `http-01`/`tls-alpn-01` (aucun droit DNS sur la passerelle), TLS 1.2 minimum.
 */
import { isIP } from 'node:net';
import { certificatPublicInterdit } from '@souverainnet/contracts';
import type pg from 'pg';
import { lireConfigurationActive } from './acces.js';
import { genererBlocsAcces, nomEnregistre, type OptionsAcces, type SiteRelaye } from './passerelles-acces.js';
import { extensionsAlignees as lireExtensionsAlignees } from './extensions.js';
import { CSP_SITE_STATIQUE } from './site-statique.js';
import { directivesCorps, empreinteRegistre, lignesCleDebit, nomZoneLimitation } from './passerelles-limites.js';

/** E-10 §5 : délai avant blocage des niveaux CRS supérieurs à 1. */
export const DELAI_BLOCAGE_NIVEAUX_SUPERIEURS_MS = 14 * 86_400_000;
/** Conservation des journaux d'accès (PKI-08) : paramétrable, 30 jours par défaut. */
export const CONSERVATION_JOURNAL_HEURES = 720;
/** Rotation du journal à l'âge (module de journal de Caddy 2.11.9 : roll_interval) : la purge se fait à la rotation. */
export const ROTATION_JOURNAL_HEURES = 24;
/** TLS 1.2 au minimum, 1.3 préféré (PKI-03). */
export const PROTOCOLES_TLS = ['tls1.2', 'tls1.3'] as const;

export interface RoutePasserelle {
  readonly nom: string;
  /** Adresse IP littérale et port (« 10.42.0.7:8080 », « [fd00::7]:8080 »). */
  readonly amont: string;
  readonly enLigneLe: Date;
  /** Niveau de paranoïa CRS visé pour ce site (2 à 4 ; le niveau 1 bloque dès la mise en ligne). */
  readonly niveauCrs: number;
  readonly websocket: boolean;
  readonly corpsMaxOctets: number;
  /** Requêtes par minute et par adresse source. */
  readonly debitParMinute: number;
  readonly actif: boolean;
  /**
   * APP-03, ADR-20 : site statique mutualisé. L'amont est le service web de Garage ; ce nom d'hôte (celui du
   * compartiment du site) lui est présenté à la place du nom public. La passerelle pose alors la CSP stricte
   * (APP-18) et n'admet que la lecture (GET, HEAD, OPTIONS).
   */
  readonly hoteAmont?: string;
  /**
   * ADM-08 : le locataire de ce site est suspendu. Le nom reste servi, mais par la page d'information fixe
   * (`PAGE_SUSPENSION`) : aucun amont n'est joint, aucune donnée du locataire n'est lue ni envoyée.
   */
  readonly suspendu?: boolean;
  /**
   * Back-office de maintenance : une fenêtre de maintenance en cours (non annulée, page_maintenance) couvre ce site. Le nom
   * reste servi, mais par la page de maintenance fixe (503 + Retry-After) ; aucun amont n'est joint. La suspension du
   * locataire (ADM-08) l'emporte.
   */
  readonly enMaintenance?: boolean;
  /**
   * APP-17, CLI-30 : le locataire a choisi le hors connexion (niveau L, A ou N du manifeste). La passerelle relaie alors
   * `/_souverain/…` du site vers l'API (service worker, bibliothèque, politique, écritures différées) : le service worker vit
   * ainsi sur l'origine du site (E-01). Sans le choix, rien n'est relayé : `/_souverain/sw.js` n'existe pas (404 du site).
   */
  readonly horsConnexion?: boolean;
}

export interface DerogationWaf {
  readonly nom: string;
  /** Niveau bloquant maintenu pendant la dérogation (1 à 3). */
  readonly niveauBloquantMax: number;
  readonly motif: string;
  readonly approuveePar: string;
  /** Demandeur : l'approbateur doit être une autre personne (droits.yaml : approbation_distincte). */
  readonly demandeePar?: string;
  readonly approuveeLe: Date;
  readonly valableJusqu: Date;
  readonly revoqueeLe?: Date | null;
}

export interface AutoriteAcme {
  /** URL du répertoire ACME de l'autorité de la région (step-ca). */
  readonly repertoire: string;
  /** Chemin, dans la passerelle, de la racine qui authentifie l'autorité. */
  readonly racine: string;
  /** Compte lié à la passerelle (EAB) : identifiants lus dans l'environnement, jamais dans la configuration. */
  readonly eab: boolean;
}

/**
 * DNS-18 (b) / E-03 §5 : une autorité est PUBLIQUE sauf si son répertoire figure, à l'identique, dans la liste des
 * répertoires ACME INTERNES de la région (`repertoiresAcmeInternes`, tirée de la configuration d'environnement :
 * `repertoiresAcmeInternesDepuisEnvironnement`). Aucune déclaration de l'appelant sur l'autorité elle-même : une
 * autorité inconnue, une liste absente ou vide, un répertoire écrit autrement (hôte voisin, autre port, autre
 * chemin) donnent « publique » — échec fermé.
 */
export function autoriteInterne(acme: AutoriteAcme, internes: ReadonlySet<string> | undefined): boolean {
  return internes?.has(acme.repertoire) === true;
}

/** Variable d'environnement qui porte les répertoires ACME internes de la région (séparés par des virgules). */
export const VARIABLE_ACME_INTERNES = 'PASSERELLE_ACME_INTERNES';

/**
 * Répertoires ACME internes déclarés par le déploiement (PKI-07 : configuration d'environnement, jamais le registre
 * des routes, jamais l'appelant d'une génération). Une valeur invalide lève : mieux vaut ne rien générer que
 * déclarer interne une autorité mal écrite.
 */
export function repertoiresAcmeInternesDepuisEnvironnement(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<string> {
  const valeurs = (env[VARIABLE_ACME_INTERNES] ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v !== '');
  for (const v of valeurs)
    if (!REPERTOIRE_ACME.test(v)) throw new Error(`${VARIABLE_ACME_INTERNES} : répertoire ACME invalide « ${v} »`);
  return new Set(valeurs);
}

export interface OptionsPasserelle {
  readonly maintenant: Date;
  readonly socketAdmin: string;
  readonly acme?: AutoriteAcme;
  readonly dossierJournal: string;
  readonly conservationJournalHeures?: number;
  /** Rotation du journal à l'âge (heures, 24 par défaut) : la conservation vaut même pour un site peu fréquenté. */
  readonly rotationJournalHeures?: number;
  readonly dossierDonnees: string;
  /** DNS-18 (b) : répertoires ACME INTERNES de la région ; toute autre autorité est publique (voir autoriteInterne). */
  readonly repertoiresAcmeInternes?: ReadonlySet<string>;
  /** DNS-18 (b) : extensions alignées (`extensionsAlignees` du registre), exigées avec une autorité publique. */
  readonly extensionsAlignees?: ReadonlySet<string>;
  /** Test seulement : certificats internes de Caddy, sans autorité. */
  readonly certificatsInternes?: boolean;
  /** T4-01, T4-02 : accès sans installation (domaine d'amorçage, origines N0) ; sans amont d'API ni configuration, rien n'est généré. */
  readonly acces?: OptionsAcces;
  /**
   * INF-05, SEC-01 : accès durable de l'administrateur au panneau (docs/exploitation/acces-administrateur.md). ABSENT = le
   * comportement d'avant : aucune exposition. Présent : la route du registre nommée `hote` n'est servie qu'aux sources du
   * `reseau` (liste blanche, 403 sinon, avant tout relais) et seulement avec une autorité de certificats INTERNE.
   */
  readonly accesAdmin?: AccesAdmin;
  /**
   * D32 (décision de l'utilisateur, à signer) : lien PUBLIC du portail des clients (inventaire `portail_clients`). ABSENT = le
   * comportement d'avant : aucune exposition. Présent : la route du registre nommée `hote` ne sert QUE le portail (racine → portail.html)
   * et les routes d'API du portail (liste fermée, refus par défaut), jamais la console ni une route de plateforme ; aucune liste blanche
   * de sources (le lien est public) ; certificat de l'autorité déclarée (publique ou interne).
   */
  readonly portailClients?: PortailClients;
}

/** Hôte public du portail des clients (inventaire `portail_clients`) : `portail.<domaine>`. */
export interface PortailClients {
  readonly hote: string;
}

/** Erreurs d'un hôte de portail ; vide s'il peut entrer dans la configuration (échec fermé sur tout doute). */
export function controlerPortailClients(p: PortailClients, accesAdmin?: AccesAdmin): string[] {
  const e: string[] = [];
  if (!NOM.test(p.hote) || p.hote.startsWith('*')) e.push(`portail des clients : hôte « ${p.hote} » invalide`);
  if (accesAdmin !== undefined && accesAdmin.hote === p.hote)
    e.push('portail des clients : le même hôte que l’accès administrateur (le portail ne sert jamais le panneau)');
  return e;
}

/**
 * D32 : tout ce que l'hôte du portail laisse passer, et RIEN d'autre (404 par défaut). Une seule expression anchée, exacte : la racine
 * (servie comme portail.html), la page, ses ressources, et les routes d'API que les écrans du portail appellent. Jamais la console
 * (index.html, /assets de la console n'existent pas à part), jamais /api/v1/{organizations sans identifiant, audit, settings, billing,
 * sessions, nodes…}, jamais une action de plateforme d'une organisation (suspendre, réactiver, supprimer).
 */
export const CHEMINS_PORTAIL_REGEXP =
  '^(/|/portail\\.html|/favicon\\.ico|/assets/[A-Za-z0-9._-]+|' +
  '/api/v1/(connexion|connexion/retour|moi|tarifs|portail/deconnexion|exercices/perte-de-site|' +
  'applications(/[A-Za-z0-9._~:@!$&()*+,;=%/-]*)?|depots-sources(/[A-Za-z0-9._~:@!$&()*+,;=%/-]*)?|' +
  'jobs/[0-9a-f-]+|organizations/[0-9a-f-]+(/consumption(/[a-z-]+)?|/actions/renommer)?))$';
/** D32 : segments de remontée, doubles barres et barres inverses : refusés avant tout relais (le chemin est celui décodé par Caddy). */
export const CHEMINS_SUSPECTS_REGEXP = '(^|/)\\.\\.?(/|$)|//|\\\\';

/** Réseau d'administration déclaré par le MOA (inventaire `acces_admin`) : jamais public, jamais « tout le monde ». */
export interface AccesAdmin {
  readonly hote: string;
  /** CIDR (IPv4 ou IPv6) d'un réseau privé : 10/8, 172.16/12, 192.168/16, 100.64/10 (VPN) ou fc00::/7. */
  readonly reseau: string;
}

/** Plages dans lesquelles doit tenir tout réseau d'administration (même liste que infra/installation/lib/inventaire.py). */
const PLAGES_ADMIN_PRIVEES: readonly string[] = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  'fc00::/7',
];

function analyserCidr(texte: string): { octets: number[]; prefixe: number } | null {
  const m = /^([0-9a-fA-F.:]+)\/(\d{1,3})$/.exec(texte);
  if (m === null) return null;
  const octets = octetsIp(m[1] ?? '');
  const prefixe = Number(m[2]);
  if (octets === null || (m[1] ?? '').includes('%') || prefixe > octets.length * 8) return null;
  return { octets, prefixe };
}

/** Vrai si les `n` premiers bits de `a` et `b` sont égaux. */
function memesBits(a: readonly number[], b: readonly number[], n: number): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < n; i += 1) {
    const mask = 0x80 >> (i % 8);
    if (((a[i >> 3] ?? 0) & mask) !== ((b[i >> 3] ?? 0) & mask)) return false;
  }
  return true;
}

/** Erreurs d'un accès administrateur ; vide s'il peut entrer dans la configuration (échec fermé sur tout doute). */
export function controlerAccesAdmin(a: AccesAdmin): string[] {
  const e: string[] = [];
  if (!NOM.test(a.hote) || a.hote.startsWith('*')) e.push(`accès administrateur : hôte « ${a.hote} » invalide`);
  const c = analyserCidr(a.reseau);
  if (c === null) {
    e.push(`accès administrateur : réseau « ${a.reseau} » invalide (CIDR attendu)`);
    return e;
  }
  if (c.prefixe === 0) e.push(`accès administrateur : réseau « ${a.reseau} » refusé (il admettrait tout le monde)`);
  // Les bits hors préfixe doivent être nuls : « 10.0.0.5/8 » est une faute de frappe, pas un réseau.
  const reste = c.octets.map((x, i) => {
    const bits = Math.max(0, Math.min(8, c.prefixe - i * 8));
    return x & (0xff >> bits);
  });
  if (reste.some((x) => x !== 0)) e.push(`accès administrateur : réseau « ${a.reseau} » : bits hors préfixe non nuls`);
  const prive = PLAGES_ADMIN_PRIVEES.some((p) => {
    const r = analyserCidr(p);
    return (
      r !== null &&
      r.octets.length === c.octets.length &&
      c.prefixe >= r.prefixe &&
      memesBits(c.octets, r.octets, r.prefixe)
    );
  });
  if (!prive)
    e.push(
      `accès administrateur : réseau « ${a.reseau} » refusé (public ou trop large : 10/8, 172.16/12, 192.168/16, 100.64/10 ou fc00::/7 exigés)`,
    );
  return e;
}

export interface NiveauxWaf {
  /** Niveaux évalués : les règles de ces niveaux sont journalisées. */
  readonly detection: number;
  /** Niveaux qui bloquent. */
  readonly blocage: number;
  readonly raison: 'mise_en_ligne' | 'cible_atteinte' | 'derogation';
  /** Prochain instant où ces niveaux changent d'eux-mêmes (J+14 ou fin de dérogation), s'il y en a un. */
  readonly prochaineBascule: Date | null;
}

const NOM = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const DOSSIER = /^\/[A-Za-z0-9_./-]{1,200}$/;
const REPERTOIRE_ACME = /^https:\/\/[a-z0-9.-]{1,253}(:\d{1,5})?\/[A-Za-z0-9_./-]{0,200}$/;

/** Octets d'une adresse IP littérale (4 pour IPv4, 16 pour IPv6, y compris la forme « ::ffff:a.b.c.d »), sinon null. */
function octetsIp(ip: string): number[] | null {
  if (isIP(ip) === 4) return ip.split('.').map(Number);
  if (isIP(ip) !== 6) return null;
  let t = ip.toLowerCase();
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(t)?.[1];
  if (v4 !== undefined) {
    const [a = 0, b = 0, c = 0, d = 0] = v4.split('.').map(Number);
    t = `${t.slice(0, -v4.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [tete = '', queue] = t.split('::');
  const groupes = (x: string): number[] => (x === '' ? [] : x.split(':').map((g) => parseInt(g, 16)));
  const h = groupes(tete);
  const q = queue === undefined ? [] : groupes(queue);
  const g = queue === undefined ? h : [...h, ...Array<number>(8 - h.length - q.length).fill(0), ...q];
  return g.flatMap((x) => [x >> 8, x & 255]);
}

function ipv4Interdite(o: readonly number[]): boolean {
  const [a = 0, b = 0] = o;
  return a === 0 || a === 127 || a >= 224 || (a === 169 && b === 254);
}

/**
 * Adresses qu'une route ne peut jamais viser : le registre ne les porte pas, et la passerelle les refuse en défense.
 * Les IPv6 qui enveloppent une IPv4 (mappée ::ffff:0:0/96, NAT64 64:ff9b::/96) sont ramenées à l'IPv4 puis jugées ;
 * IPv4-compatibles (::/96, dont :: et ::1), 6to4 (2002::/16), ULA (fc00::/7), liaison locale (fe80::/10) et
 * multicast (ff00::/8) sont refusées en bloc. Même règle côté base : fonction amont_autorise (migration 0029).
 */
export function amontInterdit(ip: string): boolean {
  const o = octetsIp(ip);
  if (o === null) return true;
  if (o.length === 4) return ipv4Interdite(o);
  const debut = (n: number): boolean => o.slice(0, n).every((x) => x === 0);
  if (debut(10) && o[10] === 255 && o[11] === 255) return ipv4Interdite(o.slice(12));
  if (o[0] === 0x00 && o[1] === 0x64 && o[2] === 0xff && o[3] === 0x9b && o.slice(4, 12).every((x) => x === 0))
    return ipv4Interdite(o.slice(12));
  if (debut(12)) return true;
  // IPv4 « traduite » (SIIT, ::ffff:0:0:0/96) et NAT64 à usage local (64:ff9b:1::/48) : l'IPv4 y est enveloppée à
  // des positions qui varient ; la plage entière est refusée plutôt que jugée.
  if (debut(8) && o[8] === 255 && o[9] === 255 && o[10] === 0 && o[11] === 0) return true;
  if (o[0] === 0x00 && o[1] === 0x64 && o[2] === 0xff && o[3] === 0x9b && o[4] === 0x00 && o[5] === 0x01) return true;
  const [a = 0, b = 0, c = 0, d = 0] = o;
  return (
    (a === 0x20 && b === 0x02) || // 6to4
    (a === 0x20 && b === 0x01 && c === 0 && d === 0) || // Teredo
    (a & 0xfe) === 0xfc ||
    (a === 0xfe && (b & 0xc0) === 0x80) ||
    (a === 0xfe && (b & 0xc0) === 0xc0) || // site-local déprécié
    (a === 0x01 && o.slice(1, 8).every((x) => x === 0)) || // 100::/64 (rejet)
    a === 0xff
  );
}

/** Erreurs de validation d'une route ; vide si la route peut entrer dans la configuration. */
export function controlerRoute(r: RoutePasserelle): string[] {
  const e: string[] = [];
  if (!NOM.test(r.nom)) e.push(`${r.nom} : nom invalide`);
  const m = /^(\[(.+)\]|([0-9.]+)):(\d{1,5})$/.exec(r.amont);
  const ip = m?.[2] ?? m?.[3] ?? '';
  const port = Number(m?.[4] ?? 0);
  if (m === null || isIP(ip) === 0 || ip.includes('%') || port < 1 || port > 65_535)
    e.push(`${r.nom} : amont « ${r.amont} » — adresse IP littérale et port exigés (E-14 §1, aucune résolution de nom)`);
  else if (amontInterdit(ip))
    e.push(`${r.nom} : amont ${ip} dans une plage interdite (boucle locale, liaison locale, multicast)`);
  if (!Number.isInteger(r.niveauCrs) || r.niveauCrs < 2 || r.niveauCrs > 4)
    e.push(`${r.nom} : niveau CRS visé hors 2 à 4 (le niveau 1 bloque dès la mise en ligne)`);
  if (!Number.isInteger(r.corpsMaxOctets) || r.corpsMaxOctets < 1024 || r.corpsMaxOctets > 1_073_741_824)
    e.push(`${r.nom} : taille de corps hors 1 Kio à 1 Gio`);
  if (!Number.isInteger(r.debitParMinute) || r.debitParMinute < 1 || r.debitParMinute > 100_000)
    e.push(`${r.nom} : débit hors 1 à 100000 requêtes par minute`);
  if (Number.isNaN(r.enLigneLe.getTime())) e.push(`${r.nom} : date de mise en ligne invalide`);
  if (r.hoteAmont !== undefined && !/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(r.hoteAmont))
    e.push(`${r.nom} : nom d'hôte amont invalide`);
  return e;
}

/** Une dérogation ne vaut que si elle est approuvée, datée, motivée, en cours et non révoquée. */
export function derogationValide(d: DerogationWaf, maintenant: Date): boolean {
  return (
    d.approuveePar.trim().length > 0 &&
    (d.demandeePar === undefined || d.demandeePar.trim().toLowerCase() !== d.approuveePar.trim().toLowerCase()) &&
    d.motif.trim().length >= 10 &&
    Number.isInteger(d.niveauBloquantMax) &&
    d.niveauBloquantMax >= 1 &&
    d.niveauBloquantMax <= 3 &&
    !Number.isNaN(d.approuveeLe.getTime()) &&
    !Number.isNaN(d.valableJusqu.getTime()) &&
    d.approuveeLe.getTime() <= maintenant.getTime() &&
    d.valableJusqu.getTime() > maintenant.getTime() &&
    (d.revoqueeLe === undefined || d.revoqueeLe === null || d.revoqueeLe.getTime() > maintenant.getTime())
  );
}

/** SEC-10 : niveaux de détection et de blocage d'un site à un instant donné. */
export function niveauxWaf(r: RoutePasserelle, derogations: readonly DerogationWaf[], maintenant: Date): NiveauxWaf {
  const bascule = r.enLigneLe.getTime() + DELAI_BLOCAGE_NIVEAUX_SUPERIEURS_MS;
  if (maintenant.getTime() < bascule)
    return { detection: r.niveauCrs, blocage: 1, raison: 'mise_en_ligne', prochaineBascule: new Date(bascule) };
  const actives = derogations.filter((d) => d.nom === r.nom && derogationValide(d, maintenant));
  const retenue = actives.reduce<DerogationWaf | null>(
    (a, d) => (a === null || d.niveauBloquantMax > a.niveauBloquantMax ? d : a),
    null,
  );
  // La dérogation ne peut que RETENIR le blocage sous le niveau visé, jamais le relever.
  if (retenue !== null && retenue.niveauBloquantMax < r.niveauCrs) {
    const fin = Math.min(
      ...actives.filter((d) => d.niveauBloquantMax === retenue.niveauBloquantMax).map((d) => d.valableJusqu.getTime()),
    );
    return {
      detection: r.niveauCrs,
      blocage: retenue.niveauBloquantMax,
      raison: 'derogation',
      prochaineBascule: new Date(fin),
    };
  }
  return { detection: r.niveauCrs, blocage: r.niveauCrs, raison: 'cible_atteinte', prochaineBascule: null };
}

/** Lignes `tls` d'un site (TLS 1.2 minimum, autorité de la région ou certificats internes d'essai). */
export function lignesTls(o: OptionsPasserelle): string[] {
  const i = '\t';
  const tls = [`${i}${i}protocols ${PROTOCOLES_TLS.join(' ')}`];
  if (o.certificatsInternes === true) tls.push(`${i}${i}issuer internal`);
  else if (o.acme !== undefined) {
    tls.push(
      `${i}${i}issuer acme {`,
      `${i}${i}${i}dir ${o.acme.repertoire}`,
      `${i}${i}${i}trusted_roots ${o.acme.racine}`,
    );
    if (o.acme.eab) tls.push(`${i}${i}${i}eab {env.PASSERELLE_EAB_ID} {env.PASSERELLE_EAB_MAC}`);
    tls.push(`${i}${i}}`);
  }
  return tls;
}

/** Lignes `log` d'un site : journal d'accès JSON, sans cookie ni autorisation (PKI-08). */
export function lignesJournal(o: OptionsPasserelle): string[] {
  const i = '\t';
  return [
    `${i}log {`,
    `${i}${i}output file ${o.dossierJournal}/acces.log {`,
    `${i}${i}${i}roll_size 50MiB`,
    `${i}${i}${i}roll_interval ${String(o.rotationJournalHeures ?? ROTATION_JOURNAL_HEURES)}h`,
    `${i}${i}${i}roll_keep_for ${String(o.conservationJournalHeures ?? CONSERVATION_JOURNAL_HEURES)}h`,
    `${i}${i}}`,
    `${i}${i}format filter {`,
    `${i}${i}${i}wrap json`,
    `${i}${i}${i}fields {`,
    `${i}${i}${i}${i}request>headers>Authorization delete`,
    `${i}${i}${i}${i}request>headers>Cookie delete`,
    `${i}${i}${i}${i}resp_headers>Set-Cookie delete`,
    `${i}${i}${i}}`,
    `${i}${i}}`,
    `${i}}`,
  ];
}

/**
 * ADM-08 : page d'information servie à la place d'un site dont le locataire est suspendu. Texte FIXE : aucune
 * valeur du locataire n'y entre (ni nom, ni motif), donc rien à échapper ; ni guillemet ni accolade, que
 * le Caddyfile interpréterait.
 */
export const PAGE_SUSPENSION =
  '<!doctype html><html lang=fr><head><meta charset=utf-8><meta name=robots content=noindex>' +
  '<title>Site suspendu</title></head><body><h1>Ce site est suspendu</h1>' +
  '<p>Ce site est momentanément inaccessible : le compte de son titulaire est suspendu. ' +
  'Les données du site sont conservées. Contactez le titulaire du site ou le support de la plateforme.</p></body></html>';
export const STATUT_SUSPENSION = 503;

/**
 * Page servie pendant une fenêtre de maintenance. Texte FIXE (aucune valeur extérieure, rien à échapper ; ni guillemet ni
 * accolade que le Caddyfile interpréterait). Retry-After : 5 minutes (valeur sans source, décision MOA).
 */
export const PAGE_MAINTENANCE =
  '<!doctype html><html lang=fr><head><meta charset=utf-8><meta name=robots content=noindex>' +
  '<title>Maintenance en cours</title></head><body><h1>Maintenance en cours</h1>' +
  '<p>Ce site est momentanément indisponible pour une opération de maintenance planifiée. ' +
  'Vos données sont conservées. Merci de réessayer dans quelques minutes.</p></body></html>';
export const RETRY_AFTER_MAINTENANCE_S = 300;

/** ADM-08 : bloc d'un site suspendu — mêmes TLS, en-têtes de sécurité et journal ; aucun amont, aucune WAF utile. */
export function blocSuspendu(r: RoutePasserelle, o: OptionsPasserelle): string {
  const i = '\t';
  return [
    `${r.nom} {`,
    `${i}tls {`,
    ...lignesTls(o),
    `${i}}`,
    `${i}header {`,
    `${i}${i}Strict-Transport-Security "max-age=31536000"`,
    `${i}${i}X-Content-Type-Options nosniff`,
    `${i}${i}Cache-Control no-store`,
    `${i}${i}Content-Security-Policy "default-src 'none'"`,
    `${i}${i}-Server`,
    `${i}}`,
    ...lignesJournal(o),
    `${i}route {`,
    `${i}${i}header Content-Type "text/html; charset=utf-8"`,
    `${i}${i}respond "${PAGE_SUSPENSION}" ${String(STATUT_SUSPENSION)}`,
    `${i}}`,
    `}`,
  ].join('\n');
}

/** Site couvert par une fenêtre de maintenance : même enveloppe que `blocSuspendu`, page et Retry-After propres. */
export function blocMaintenance(r: RoutePasserelle, o: OptionsPasserelle): string {
  const i = '\t';
  return [
    `${r.nom} {`,
    `${i}tls {`,
    ...lignesTls(o),
    `${i}}`,
    `${i}header {`,
    `${i}${i}Strict-Transport-Security "max-age=31536000"`,
    `${i}${i}X-Content-Type-Options nosniff`,
    `${i}${i}Cache-Control no-store`,
    `${i}${i}Retry-After "${String(RETRY_AFTER_MAINTENANCE_S)}"`,
    `${i}${i}Content-Security-Policy "default-src 'none'"`,
    `${i}${i}-Server`,
    `${i}}`,
    ...lignesJournal(o),
    `${i}route {`,
    `${i}${i}header Content-Type "text/html; charset=utf-8"`,
    `${i}${i}respond "${PAGE_MAINTENANCE}" ${String(STATUT_SUSPENSION)}`,
    `${i}}`,
    `}`,
  ].join('\n');
}

/**
 * T4-02 : ajouts propres à un relais N0 dans le `reverse_proxy` d'un site (réécriture des en-têtes, E-01 §4 et §5).
 * `hote` remplace le nom d'hôte présenté à l'amont (par défaut celui du compartiment d'un site statique, sinon l'hôte
 * public d'origine).
 */
export interface ExtrasProxy {
  readonly hote?: string;
  readonly enTetesHaut?: readonly string[];
  readonly enTetesBas?: readonly string[];
}

/**
 * Intérieur d'une route de site (lecture seule d'un site statique, WebSocket, limitation de débit, pare-feu applicatif,
 * relais) à l'indentation `p`. Partagé par le bloc d'un nom (`bloc`) et par les origines N0 (passerelles-acces.ts) : une
 * seule logique de protection (INV-05) ; la zone de limitation est celle du nom `zone`.
 */
export function interieurRoute(
  r: RoutePasserelle,
  n: NiveauxWaf,
  o: OptionsPasserelle,
  p: string,
  zone: string = r.nom,
  extras: ExtrasProxy = {},
): string[] {
  const i = '\t';
  const hote = extras.hote ?? r.hoteAmont;
  return [
    ...(r.hoteAmont !== undefined
      ? [`${p}@ecriture not method GET HEAD OPTIONS`, `${p}respond @ecriture "Site statique : lecture seule" 405`]
      : []),
    ...(r.websocket
      ? []
      : [`${p}@upgrade header Upgrade *websocket*`, `${p}respond @upgrade "WebSocket non déclaré pour ce site" 400`]),
    // PKI-08 : clé de limitation = l'adresse (IPv6 : son /64) ; zone propre au site, nom injectif.
    ...lignesCleDebit('{remote_host}', p),
    `${p}rate_limit {`,
    `${p}${i}zone ${nomZoneLimitation(zone)} {`,
    `${p}${i}${i}key {cle_debit}`,
    `${p}${i}${i}events ${String(r.debitParMinute)}`,
    `${p}${i}${i}window 1m`,
    `${p}${i}}`,
    `${p}}`,
    `${p}coraza_waf {`,
    `${p}${i}load_owasp_crs`,
    `${p}${i}directives \``,
    `${p}${i}${i}Include @coraza.conf-recommended`,
    // PKI-08 : la borne de corps du pare-feu suit celle du site (la recommandée plafonne à 13 107 200 octets).
    ...directivesCorps(r.corpsMaxOctets).map((x) => `${p}${i}${i}${x}`),
    `${p}${i}${i}Include @crs-setup.conf.example`,
    `${p}${i}${i}SecAction "id:900000,phase:1,pass,t:none,nolog,setvar:tx.blocking_paranoia_level=${String(n.blocage)}"`,
    `${p}${i}${i}SecAction "id:900001,phase:1,pass,t:none,nolog,setvar:tx.detection_paranoia_level=${String(n.detection)}"`,
    `${p}${i}${i}Include @owasp_crs/*.conf`,
    `${p}${i}${i}SecRuleEngine On`,
    `${p}${i}\``,
    `${p}}`,
    `${p}reverse_proxy ${r.amont} {`,
    ...(hote !== undefined ? [`${p}${i}header_up Host ${hote}`] : []),
    ...(extras.enTetesHaut ?? []).map((x) => `${p}${i}${x}`),
    ...(extras.enTetesBas ?? []).map((x) => `${p}${i}${x}`),
    `${p}${i}stream_close_delay 5m`,
    `${p}${i}transport http {`,
    `${p}${i}${i}dial_timeout 5s`,
    `${p}${i}${i}response_header_timeout 60s`,
    `${p}${i}}`,
    `${p}}`,
  ];
}

/** Chemins du site relayés vers l'API, et leur route (voir docs/exploitation/hors-connexion.md §2). Une seule table. */
export const RELAIS_HORS_CONNEXION: readonly { readonly chemin: string; readonly api: (nom: string) => string }[] = [
  { chemin: '/_souverain/sw.js', api: (n) => `/api/v1/hors-connexion/sites/${n}/sw.js` },
  { chemin: '/_souverain/hors-connexion.js', api: () => '/api/v1/hors-connexion/client.js' },
  { chemin: '/_souverain/politique', api: (n) => `/api/v1/hors-connexion/sites/${n}/politique` },
  { chemin: '/_souverain/actions', api: (n) => `/api/v1/hors-connexion/sites/${n}/actions` },
];

/** Lignes du relais `/_souverain/…` (vide sans choix du locataire ou sans amont d'API déclaré). */
export function lignesRelaisHorsConnexion(r: RoutePasserelle, o: OptionsPasserelle, p: string): string[] {
  const amontApi = o.acces?.amontApi;
  if (r.horsConnexion !== true || amontApi === undefined) return [];
  const i = '\t';
  return RELAIS_HORS_CONNEXION.flatMap((x, k) => [
    `${p}@hc${String(k)} path ${x.chemin}`,
    `${p}handle @hc${String(k)} {`,
    `${p}${i}rewrite * ${x.api(r.nom)}`,
    `${p}${i}reverse_proxy ${amontApi} {`,
    `${p}${i}${i}header_up Host ${r.nom}`,
    `${p}${i}${i}transport http {`,
    `${p}${i}${i}${i}dial_timeout 5s`,
    `${p}${i}${i}${i}response_header_timeout 15s`,
    `${p}${i}${i}}`,
    `${p}${i}}`,
    `${p}}`,
  ]);
}

function bloc(
  r: RoutePasserelle,
  n: NiveauxWaf,
  o: OptionsPasserelle,
  reseauAutorise?: string,
  portail = false,
): string {
  const i = '\t';
  return [
    `${r.nom} {`,
    `${i}tls {`,
    ...lignesTls(o),
    `${i}}`,
    `${i}encode zstd gzip`,
    `${i}request_body {`,
    `${i}${i}max_size ${String(r.corpsMaxOctets)}`,
    `${i}}`,
    `${i}header {`,
    `${i}${i}Strict-Transport-Security "max-age=31536000"`,
    `${i}${i}X-Content-Type-Options nosniff`,
    `${i}${i}?Referrer-Policy strict-origin-when-cross-origin`,
    `${i}${i}?X-Frame-Options SAMEORIGIN`,
    ...(r.hoteAmont !== undefined ? [`${i}${i}Content-Security-Policy "${CSP_SITE_STATIQUE}"`] : []),
    `${i}${i}-Server`,
    `${i}}`,
    ...lignesJournal(o),
    `${i}route {`,
    // INF-05, SEC-01 : liste blanche de sources AVANT tout relais ; l'adresse vue est celle de la connexion (aucun en-tête).
    ...(reseauAutorise !== undefined
      ? [
          `${i}${i}@hors_reseau_admin not remote_ip ${reseauAutorise}`,
          `${i}${i}respond @hors_reseau_admin "Accès réservé au réseau d'administration" 403`,
        ]
      : []),
    // D32 : hôte PUBLIC du portail des clients : refus par défaut (404) de tout ce qui n'est pas le portail ou ses routes d'API ; la
    // racine sert portail.html (jamais la console). Aucune liste blanche de sources : le lien est public par décision de l'utilisateur.
    ...(portail
      ? [
          `${i}${i}@portail_suspect path_regexp portail_suspect \`${CHEMINS_SUSPECTS_REGEXP}\``,
          `${i}${i}respond @portail_suspect "Introuvable" 404`,
          `${i}${i}@hors_portail not path_regexp portail_permis \`${CHEMINS_PORTAIL_REGEXP}\``,
          `${i}${i}respond @hors_portail "Introuvable" 404`,
          `${i}${i}@portail_racine path /`,
          `${i}${i}rewrite @portail_racine /portail.html`,
        ]
      : []),
    ...lignesRelaisHorsConnexion(r, o, `${i}${i}`),
    ...interieurRoute(r, n, o, `${i}${i}`),
    `${i}}`,
    `}`,
  ].join('\n');
}

export interface ConfigurationGeneree {
  readonly caddyfile: string;
  /** Sites écartés et dérogations ignorées, avec la raison : rien n'est écarté en silence. */
  readonly anomalies: readonly string[];
  /** Niveaux appliqués à chaque site. */
  readonly niveaux: ReadonlyMap<string, NiveauxWaf>;
  /** Instant à partir duquel la configuration doit être régénérée (J+14, fin de dérogation). */
  readonly prochaineGeneration: Date | null;
}

/** PKI-07 : le fichier de configuration complet d'une passerelle, déterministe pour un état du registre donné. */
export function genererConfiguration(
  routes: readonly RoutePasserelle[],
  derogations: readonly DerogationWaf[],
  o: OptionsPasserelle,
): ConfigurationGeneree {
  const anomalies: string[] = [];
  for (const [nom, valeur] of [
    ['socket d’administration', o.socketAdmin],
    ['dossier du journal', o.dossierJournal],
    ['dossier de données', o.dossierDonnees],
  ] as const)
    if (!DOSSIER.test(valeur) || valeur.includes('..')) throw new Error(`${nom} invalide : « ${valeur} »`);
  if (o.acme !== undefined && (!REPERTOIRE_ACME.test(o.acme.repertoire) || !DOSSIER.test(o.acme.racine)))
    throw new Error('autorité ACME invalide : HTTPS et chemin simples exigés');
  if (o.acme === undefined && o.certificatsInternes !== true)
    throw new Error('aucune autorité de certificats configurée');
  // DNS-18 (b) : échec fermé — l'autorité est publique tant qu'elle n'est pas déclarée interne par le déploiement ;
  // sans la liste des extensions alignées, rien ne garantit qu'aucun de leurs noms n'obtiendrait un certificat public.
  const publique = o.acme !== undefined && !autoriteInterne(o.acme, o.repertoiresAcmeInternes);
  if (publique && o.extensionsAlignees === undefined)
    throw new Error('autorité publique (ou non déclarée interne) sans liste des extensions alignées (DNS-18)');

  if (o.accesAdmin !== undefined) {
    const refus = controlerAccesAdmin(o.accesAdmin);
    if (refus.length > 0) throw new Error(refus.join(' ; '));
    // L'administration n'obtient JAMAIS un certificat d'une autorité publique : PKI interne exigée (PKI-01, INF-05).
    if (publique)
      throw new Error('accès administrateur refusé : autorité de certificats publique (PKI interne exigée)');
  }

  if (o.portailClients !== undefined) {
    const refus = controlerPortailClients(o.portailClients, o.accesAdmin);
    if (refus.length > 0) throw new Error(refus.join(' ; '));
  }

  for (const d of derogations)
    if (!derogationValide(d, o.maintenant)) {
      const expiree = d.valableJusqu.getTime() <= o.maintenant.getTime();
      anomalies.push(
        `${d.nom} : dérogation ignorée (${expiree ? 'expirée' : 'non approuvée, non datée, révoquée ou pas encore en vigueur'})`,
      );
    }

  const niveaux = new Map<string, NiveauxWaf>();
  const blocs: string[] = [];
  const relayes: SiteRelaye[] = [];
  const vus = new Set<string>();
  let prochaine: number | null = null;
  const trier = [...routes].sort((a, b) => (a.nom < b.nom ? -1 : a.nom > b.nom ? 1 : 0));
  for (const r of trier) {
    // ADM-08 : un site suspendu reste servi (page d'information) même si sa route est désactivée ; seul son nom
    // compte, aucun amont n'est joint.
    const suspendu = r.suspendu === true;
    // Fenêtre de maintenance : le site reste servi (page de maintenance) même si sa route est momentanément inactive.
    const enMaintenance = !suspendu && r.enMaintenance === true;
    if (!r.actif && !suspendu && !enMaintenance) continue;
    const erreurs =
      suspendu || enMaintenance ? (NOM.test(r.nom) ? [] : [`${r.nom} : nom invalide`]) : controlerRoute(r);
    if (vus.has(r.nom)) erreurs.push(`${r.nom} : route en double`);
    if (publique && certificatPublicInterdit(r.nom, o.extensionsAlignees ?? new Set()))
      erreurs.push(`${r.nom} : extension alignée, aucun certificat de l’autorité publique (DNS-18)`);
    if (erreurs.length > 0) {
      anomalies.push(...erreurs.map((x) => `route écartée — ${x}`));
      continue;
    }
    vus.add(r.nom);
    if (suspendu) {
      blocs.push(blocSuspendu(r, o));
      relayes.push({ route: r, niveaux: null });
      continue;
    }
    if (enMaintenance) {
      blocs.push(blocMaintenance(r, o));
      relayes.push({ route: r, niveaux: null });
      continue;
    }
    const n = niveauxWaf(r, derogations, o.maintenant);
    niveaux.set(r.nom, n);
    if (n.prochaineBascule !== null && (prochaine === null || n.prochaineBascule.getTime() < prochaine))
      prochaine = n.prochaineBascule.getTime();
    blocs.push(
      bloc(r, n, o, r.nom === o.accesAdmin?.hote ? o.accesAdmin.reseau : undefined, r.nom === o.portailClients?.hote),
    );
    relayes.push({ route: r, niveaux: n });
  }
  if (o.accesAdmin !== undefined && !vus.has(o.accesAdmin.hote))
    anomalies.push(
      `accès administrateur : la route ${o.accesAdmin.hote} est absente du registre (ou écartée) : le panneau n'est PAS exposé`,
    );
  if (o.portailClients !== undefined && !vus.has(o.portailClients.hote))
    anomalies.push(
      `portail des clients : la route ${o.portailClients.hote} est absente du registre (ou écartée) : le portail n'est PAS exposé`,
    );
  const acces = genererBlocsAcces(relayes, o);
  blocs.push(...acces.blocs);
  anomalies.push(...acces.anomalies);

  const global = [
    '{',
    `\tadmin unix/${o.socketAdmin}|0700`,
    `\tstorage file_system ${o.dossierDonnees}/caddy`,
    '\tservers {',
    '\t\tprotocols h1 h2 h3',
    '\t\ttimeouts {',
    '\t\t\tread_header 10s',
    '\t\t\tread_body 60s',
    '\t\t\twrite 10m',
    '\t\t\tidle 2m',
    '\t\t}',
    '\t}',
    '}',
  ].join('\n');
  return {
    caddyfile: `${[`# Généré depuis le registre (PKI-07) — ne pas modifier à la main.`, global, ...blocs].join('\n\n')}\n`,
    anomalies,
    niveaux,
    prochaineGeneration: prochaine === null ? null : new Date(prochaine),
  };
}

/** Ce que la passerelle lit du registre : routes, dérogations et extensions alignées (DNS-18 b, une seule source). */
export interface LectureRegistre {
  routes: RoutePasserelle[];
  derogations: DerogationWaf[];
  /** Extensions alignées du registre : toujours fournies, jamais déclarées par l'appelant. */
  extensionsAlignees: ReadonlySet<string>;
  /** T4-01, T4-02 : configuration signée des domaines publics, générations et extensions déclarées (registre). */
  acces?: Pick<OptionsAcces, 'configuration' | 'generations' | 'extensionsDeclarees'> & { empreinte: string };
  /** Raison pour laquelle la configuration des domaines n'a pas pu être lue (alerte ; le reste est généré). */
  accesErreur?: string;
}

/** PKI-07 : lit le REGISTRE (seule source de vérité des routes, INV-05) et en tire routes, dérogations et extensions alignées. */
export async function lireRegistrePasserelle(db: pg.Pool | pg.PoolClient, region: string): Promise<LectureRegistre> {
  const r = await db.query<{
    nom: string;
    amont: string;
    en_ligne_le: Date;
    niveau_crs: number;
    websocket: boolean;
    corps_max_octets: string;
    debit_par_minute: number;
    actif: boolean;
    hote_amont: string | null;
    suspendu: boolean;
    en_maintenance: boolean;
    hors_connexion: boolean;
  }>(
    // ADM-08 : un nom servi par une application d'une organisation suspendue est servi par la page d'information.
    `SELECT r.nom, r.amont, r.en_ligne_le, r.niveau_crs, r.websocket, r.corps_max_octets, r.debit_par_minute, r.actif, r.hote_amont,
            EXISTS (SELECT 1 FROM routes_application ra
                      JOIN applications a ON a.id = ra.application_id
                      JOIN organisations o ON o.id = a.organisation_id
                     WHERE ra.nom_complet = r.nom AND o.etat = 'SUSPENDUE') AS suspendu,
            -- Back-office de maintenance : fenêtre en cours, non annulée, avec page de maintenance (sites vides = tous).
            EXISTS (SELECT 1 FROM fenetres_maintenance f
                     WHERE f.page_maintenance AND f.annulee_le IS NULL AND f.debut <= now() AND now() < f.fin
                       AND f.region = r.region AND (cardinality(f.sites) = 0 OR r.nom = ANY (f.sites))) AS en_maintenance,
            -- Choix du locataire (APP-17) : niveau L, A ou N dans le manifeste de l'application qui porte ce nom.
            EXISTS (SELECT 1 FROM routes_application ra
                      JOIN applications a ON a.id = ra.application_id
                     WHERE ra.nom_complet = r.nom AND a.manifeste #>> '{spec,offline,level}' IN ('L', 'A', 'N')) AS hors_connexion
       FROM routes_passerelle r WHERE r.region = $1 ORDER BY r.nom`,
    [region],
  );
  const d = await db.query<{
    nom: string;
    niveau_bloquant_max: number;
    motif: string;
    approuvee_par: string;
    demandee_par: string;
    approuvee_le: Date;
    valable_jusqu: Date;
    revoquee_le: Date | null;
  }>(
    `SELECT r.nom, d.niveau_bloquant_max, d.motif, a.approuvee_par, a.demandee_par, a.approuvee_le, d.valable_jusqu,
            d.revoquee_le
       FROM derogations_waf d
       JOIN routes_passerelle r ON r.id = d.route_id
       JOIN approbations_derogation a ON a.id = d.approbation_id
      WHERE r.region = $1`,
    [region],
  );
  const extensionsDeclarees = new Set(
    (await db.query<{ nom: string }>("SELECT nom FROM extensions WHERE etat = 'ACTIVE'")).rows.map((l) => l.nom),
  );
  let acces: LectureRegistre['acces'];
  let accesErreur: string | undefined;
  try {
    const c = await lireConfigurationActive(db, extensionsDeclarees);
    if (c !== null) {
      const bases = [...new Set(r.rows.map((x) => nomEnregistre(x.nom)))];
      const g = await db.query<{ nom: string; generation: number }>(
        `SELECT n.etiquette || '.' || e.nom AS nom, n.generation FROM noms n JOIN extensions e ON e.id = n.extension_id
          WHERE n.generation >= 1 AND (n.etiquette || '.' || e.nom) = ANY($1::text[])`,
        [bases],
      );
      acces = {
        configuration: c.configuration,
        generations: new Map(g.rows.map((x) => [x.nom, x.generation])),
        extensionsDeclarees,
        empreinte: c.empreinte,
      };
    }
  } catch (e) {
    // Une configuration illisible n'arrête pas les passerelles des sites : l'accès sans installation est alerté.
    accesErreur = e instanceof Error ? e.message : String(e);
  }
  return {
    extensionsAlignees: await lireExtensionsAlignees(db),
    ...(acces !== undefined ? { acces } : {}),
    ...(accesErreur !== undefined ? { accesErreur } : {}),
    routes: r.rows.map((x) => ({
      nom: x.nom,
      amont: x.amont,
      enLigneLe: x.en_ligne_le,
      niveauCrs: x.niveau_crs,
      websocket: x.websocket,
      corpsMaxOctets: Number(x.corps_max_octets),
      debitParMinute: x.debit_par_minute,
      actif: x.actif,
      ...(x.hote_amont !== null ? { hoteAmont: x.hote_amont } : {}),
      suspendu: x.suspendu,
      ...(x.en_maintenance ? { enMaintenance: true } : {}),
      ...(x.hors_connexion ? { horsConnexion: true } : {}),
    })),
    derogations: d.rows.map((x) => ({
      nom: x.nom,
      niveauBloquantMax: x.niveau_bloquant_max,
      motif: x.motif,
      approuveePar: x.approuvee_par,
      demandeePar: x.demandee_par,
      approuveeLe: x.approuvee_le,
      valableJusqu: x.valable_jusqu,
      revoqueeLe: x.revoquee_le,
    })),
  };
}

/** Porte du planificateur : lecture du registre et application sur la passerelle (appliquer.sh). */
export interface PortePasserelle {
  lire(): Promise<LectureRegistre>;
  /** Code de retour d'appliquer.sh (0 appliquée). */
  appliquer(caddyfile: string): Promise<number>;
}

export interface EtatPlanificateur {
  /** Instant de la prochaine régénération voulue ; null : rien à attendre. */
  readonly prochaineGeneration: Date | null;
  /** Vrai une fois qu'une configuration a été appliquée. */
  readonly appliquee: boolean;
  /**
   * Empreinte de la dernière configuration appliquée. Une modification du registre (suspension d'un locataire,
   * ADM-08 ; nouvelle route) change l'empreinte : elle est appliquée au tour suivant, sans attendre J+14.
   */
  readonly empreinte?: string;
}

/**
 * SEC-10 / PKI-07 : tour du planificateur. Le registre est LU à chaque tour. La configuration est régénérée et
 * appliquée au premier tour, chaque fois que le registre a changé (nouvelle route, site désactivé, dérogation révoquée
 * ou ajoutée), et chaque fois que `prochaineGeneration` (J+14 d'un site, fin de dérogation) est atteinte : rien
 * n'attend d'action humaine. Ne lève jamais ; un échec est alerté et réessayé au tour suivant.
 */
export async function tourPasserelles(
  etat: EtatPlanificateur,
  porte: PortePasserelle,
  options: (maintenant: Date) => Omit<OptionsPasserelle, 'maintenant'>,
  maintenant: () => Date,
  alerter: (message: string, champs: Record<string, unknown>) => void,
): Promise<EtatPlanificateur> {
  const t = maintenant();
  try {
    const { routes, derogations, extensionsAlignees, acces, accesErreur } = await porte.lire();
    // Le registre entier (routes, dérogations, extensions alignées) décide s'il faut régénérer : toute modification
    // (suspension d'un locataire, nouvelle route, dérogation révoquée) est appliquée au tour suivant.
    const empreinte = empreinteRegistre({
      routes,
      derogations,
      extensions: [...extensionsAlignees].sort(),
      acces:
        acces === undefined ? null : { empreinte: acces.empreinte, generations: [...(acces.generations ?? [])].sort() },
    });
    const echeance = etat.prochaineGeneration !== null && etat.prochaineGeneration.getTime() <= t.getTime();
    if (etat.appliquee && etat.empreinte === empreinte && !echeance) return etat;
    // DNS-18 (b) : la liste vient du registre, lue à chaque tour ; elle l'emporte sur toute valeur des options.
    const base = options(t);
    const c = genererConfiguration(routes, derogations, {
      ...base,
      maintenant: t,
      extensionsAlignees,
      ...(acces !== undefined ? { acces: { ...base.acces, ...acces } } : {}),
    });
    if (accesErreur !== undefined)
      alerter('passerelle : configuration des domaines publics illisible', { erreur: accesErreur });
    if (c.anomalies.length > 0) alerter('passerelle : anomalies de configuration', { anomalies: c.anomalies });
    const code = await porte.appliquer(c.caddyfile);
    if (code !== 0) {
      alerter('passerelle : configuration non appliquée', { code });
      return etat;
    }
    return { prochaineGeneration: c.prochaineGeneration, appliquee: true, empreinte };
  } catch (e) {
    alerter('passerelle : régénération en échec', { erreur: e instanceof Error ? e.message : String(e) });
    return etat;
  }
}

/** Planificateur de fond : un tour toutes les `intervalleMs` (30 s), jamais deux à la fois. */
export function demarrerPlanificateurPasserelles(
  porte: PortePasserelle,
  options: (maintenant: Date) => Omit<OptionsPasserelle, 'maintenant'>,
  alerter: (message: string, champs: Record<string, unknown>) => void,
  intervalleMs = 30_000,
  maintenant: () => Date = () => new Date(),
): () => Promise<void> {
  let etat: EtatPlanificateur = { prochaineGeneration: null, appliquee: false };
  let enCours: Promise<unknown> = Promise.resolve();
  const minuterie = setInterval(() => {
    enCours = enCours.then(async () => {
      etat = await tourPasserelles(etat, porte, options, maintenant, alerter);
    });
  }, intervalleMs);
  minuterie.unref();
  return async () => {
    clearInterval(minuterie);
    await enCours;
  };
}
