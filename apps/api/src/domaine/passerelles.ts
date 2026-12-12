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
import type pg from 'pg';

/** E-10 §5 : délai avant blocage des niveaux CRS supérieurs à 1. */
export const DELAI_BLOCAGE_NIVEAUX_SUPERIEURS_MS = 14 * 86_400_000;
/** Conservation des journaux d'accès (PKI-08) : paramétrable, 30 jours par défaut. */
export const CONSERVATION_JOURNAL_HEURES = 720;
/** TLS 1.2 au minimum, 1.3 préféré (PKI-03). */
export const PROTOCOLES_TLS = ['tls1.2', 'tls1.3'] as const;

export interface RoutePasserelle {
  readonly nom: string;
  /** Adresse IP littérale et port (« 10.42.0.7:8080 », « [fd00::7]:8080 »). */
  readonly amont: string;
  readonly enLigneLe: Date;
  /** Niveau de paranoïa CRS visé pour ce site (1 à 4). */
  readonly niveauCrs: number;
  readonly websocket: boolean;
  readonly corpsMaxOctets: number;
  /** Requêtes par minute et par adresse source. */
  readonly debitParMinute: number;
  readonly actif: boolean;
}

export interface DerogationWaf {
  readonly nom: string;
  /** Niveau bloquant maintenu pendant la dérogation (1 à 3). */
  readonly niveauBloquantMax: number;
  readonly motif: string;
  readonly approuveePar: string;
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

export interface OptionsPasserelle {
  readonly maintenant: Date;
  readonly socketAdmin: string;
  readonly acme?: AutoriteAcme;
  readonly dossierJournal: string;
  readonly conservationJournalHeures?: number;
  readonly dossierDonnees: string;
  /** Test seulement : certificats internes de Caddy, sans autorité. */
  readonly certificatsInternes?: boolean;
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

/** Adresses qu'une route ne peut jamais viser : le registre ne les porte pas, et la passerelle les refuse en défense. */
function amontInterdit(ip: string): boolean {
  if (ip.includes(':')) return ip === '::' || ip === '::1' || /^fe[89ab]/i.test(ip) || /^ff/i.test(ip);
  const [a = 0, b = 0] = ip.split('.').map(Number);
  return a === 0 || a === 127 || a >= 224 || (a === 169 && b === 254);
}

/** Erreurs de validation d'une route ; vide si la route peut entrer dans la configuration. */
export function controlerRoute(r: RoutePasserelle): string[] {
  const e: string[] = [];
  if (!NOM.test(r.nom)) e.push(`${r.nom} : nom invalide`);
  const m = /^(\[(.+)\]|([0-9.]+)):(\d{1,5})$/.exec(r.amont);
  const ip = m?.[2] ?? m?.[3] ?? '';
  const port = Number(m?.[4] ?? 0);
  if (m === null || isIP(ip) === 0 || port < 1 || port > 65_535)
    e.push(`${r.nom} : amont « ${r.amont} » — adresse IP littérale et port exigés (E-14 §1, aucune résolution de nom)`);
  else if (amontInterdit(ip))
    e.push(`${r.nom} : amont ${ip} dans une plage interdite (boucle locale, liaison locale, multicast)`);
  if (!Number.isInteger(r.niveauCrs) || r.niveauCrs < 1 || r.niveauCrs > 4) e.push(`${r.nom} : niveau CRS hors 1 à 4`);
  if (!Number.isInteger(r.corpsMaxOctets) || r.corpsMaxOctets < 1024 || r.corpsMaxOctets > 1_073_741_824)
    e.push(`${r.nom} : taille de corps hors 1 Kio à 1 Gio`);
  if (!Number.isInteger(r.debitParMinute) || r.debitParMinute < 1 || r.debitParMinute > 100_000)
    e.push(`${r.nom} : débit hors 1 à 100000 requêtes par minute`);
  if (Number.isNaN(r.enLigneLe.getTime())) e.push(`${r.nom} : date de mise en ligne invalide`);
  return e;
}

/** Une dérogation ne vaut que si elle est approuvée, datée, motivée, en cours et non révoquée. */
export function derogationValide(d: DerogationWaf, maintenant: Date): boolean {
  return (
    d.approuveePar.trim().length > 0 &&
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

function bloc(r: RoutePasserelle, n: NiveauxWaf, o: OptionsPasserelle): string {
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
  return [
    `${r.nom} {`,
    `${i}tls {`,
    ...tls,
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
    `${i}${i}-Server`,
    `${i}}`,
    `${i}log {`,
    `${i}${i}output file ${o.dossierJournal}/acces.log {`,
    `${i}${i}${i}roll_size 50MiB`,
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
    `${i}route {`,
    ...(r.websocket
      ? []
      : [
          `${i}${i}@upgrade header Upgrade *websocket*`,
          `${i}${i}respond @upgrade "WebSocket non déclaré pour ce site" 400`,
        ]),
    `${i}${i}rate_limit {`,
    `${i}${i}${i}zone s_${r.nom.replace(/[^a-z0-9]/g, '_')} {`,
    `${i}${i}${i}${i}key {remote_host}`,
    `${i}${i}${i}${i}events ${String(r.debitParMinute)}`,
    `${i}${i}${i}${i}window 1m`,
    `${i}${i}${i}}`,
    `${i}${i}}`,
    `${i}${i}coraza_waf {`,
    `${i}${i}${i}load_owasp_crs`,
    `${i}${i}${i}directives \``,
    `${i}${i}${i}${i}Include @coraza.conf-recommended`,
    `${i}${i}${i}${i}Include @crs-setup.conf.example`,
    `${i}${i}${i}${i}SecAction "id:900000,phase:1,pass,t:none,nolog,setvar:tx.blocking_paranoia_level=${String(n.blocage)}"`,
    `${i}${i}${i}${i}SecAction "id:900001,phase:1,pass,t:none,nolog,setvar:tx.detection_paranoia_level=${String(n.detection)}"`,
    `${i}${i}${i}${i}Include @owasp_crs/*.conf`,
    `${i}${i}${i}${i}SecRuleEngine On`,
    `${i}${i}${i}\``,
    `${i}${i}}`,
    `${i}${i}reverse_proxy ${r.amont} {`,
    `${i}${i}${i}stream_close_delay 5m`,
    `${i}${i}${i}transport http {`,
    `${i}${i}${i}${i}dial_timeout 5s`,
    `${i}${i}${i}${i}response_header_timeout 60s`,
    `${i}${i}${i}}`,
    `${i}${i}}`,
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

  for (const d of derogations)
    if (!derogationValide(d, o.maintenant)) {
      const expiree = d.valableJusqu.getTime() <= o.maintenant.getTime();
      anomalies.push(
        `${d.nom} : dérogation ignorée (${expiree ? 'expirée' : 'non approuvée, non datée, révoquée ou pas encore en vigueur'})`,
      );
    }

  const niveaux = new Map<string, NiveauxWaf>();
  const blocs: string[] = [];
  const vus = new Set<string>();
  let prochaine: number | null = null;
  const trier = [...routes].sort((a, b) => (a.nom < b.nom ? -1 : a.nom > b.nom ? 1 : 0));
  for (const r of trier) {
    if (!r.actif) continue;
    const erreurs = controlerRoute(r);
    if (vus.has(r.nom)) erreurs.push(`${r.nom} : route en double`);
    if (erreurs.length > 0) {
      anomalies.push(...erreurs.map((x) => `route écartée — ${x}`));
      continue;
    }
    vus.add(r.nom);
    const n = niveauxWaf(r, derogations, o.maintenant);
    niveaux.set(r.nom, n);
    if (n.prochaineBascule !== null && (prochaine === null || n.prochaineBascule.getTime() < prochaine))
      prochaine = n.prochaineBascule.getTime();
    blocs.push(bloc(r, n, o));
  }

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

/** PKI-07 : lit le REGISTRE (seule source de vérité des routes, INV-05) et en tire routes et dérogations. */
export async function lireRegistrePasserelle(
  db: pg.Pool | pg.PoolClient,
  region: string,
): Promise<{ routes: RoutePasserelle[]; derogations: DerogationWaf[] }> {
  const r = await db.query<{
    nom: string;
    amont: string;
    en_ligne_le: Date;
    niveau_crs: number;
    websocket: boolean;
    corps_max_octets: string;
    debit_par_minute: number;
    actif: boolean;
  }>(
    `SELECT nom, amont, en_ligne_le, niveau_crs, websocket, corps_max_octets, debit_par_minute, actif
       FROM routes_passerelle WHERE region = $1 ORDER BY nom`,
    [region],
  );
  const d = await db.query<{
    nom: string;
    niveau_bloquant_max: number;
    motif: string;
    approuvee_par: string;
    approuvee_le: Date;
    valable_jusqu: Date;
    revoquee_le: Date | null;
  }>(
    `SELECT r.nom, d.niveau_bloquant_max, d.motif, d.approuvee_par, d.approuvee_le, d.valable_jusqu, d.revoquee_le
       FROM derogations_waf d JOIN routes_passerelle r ON r.id = d.route_id WHERE r.region = $1`,
    [region],
  );
  return {
    routes: r.rows.map((x) => ({
      nom: x.nom,
      amont: x.amont,
      enLigneLe: x.en_ligne_le,
      niveauCrs: x.niveau_crs,
      websocket: x.websocket,
      corpsMaxOctets: Number(x.corps_max_octets),
      debitParMinute: x.debit_par_minute,
      actif: x.actif,
    })),
    derogations: d.rows.map((x) => ({
      nom: x.nom,
      niveauBloquantMax: x.niveau_bloquant_max,
      motif: x.motif,
      approuveePar: x.approuvee_par,
      approuveeLe: x.approuvee_le,
      valableJusqu: x.valable_jusqu,
      revoqueeLe: x.revoquee_le,
    })),
  };
}
