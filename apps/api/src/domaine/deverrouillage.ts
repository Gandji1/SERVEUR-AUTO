import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import { PARTS, SEUIL, partager, reconstituer } from './secours.js';

/**
 * AUT-04, AUT-05 (T3-08) — politique de déverrouillage des disques selon l'erratum E-04 (qui prime sur le texte l. 1359).
 *
 * Nœud de grappe : politique IMBRIQUÉE `{t:2, pins:{tpm2:{PCR 7}, sss:{t:1, pins:{tang:[A,B]}}}}` — le TPM est toujours
 * exigé, un seul Tang suffit. Une politique plate « 2 parmi {TPM, Tang A, Tang B} » ouvre un disque SANS TPM dès que les deux
 * Tang répondent (Tang n'authentifie pas son client) : `verifierPolitiqueNoeud` la refuse, par propriété (jeu de disponibilités),
 * pas seulement par la forme. Socle : TPM seul (PCR 7, plus PCR 11 si image unifiée). Tang n'est joignable que depuis le réseau
 * de gestion. Repli : phrase de passe aléatoire de 128 bits par nœud, partagée 3 sur 5 (CNT-02), renouvelée après chaque usage,
 * reconstitution journalisée (SEC-14). La phrase de passe et les parts ne sont JAMAIS écrites en base ni dans un journal.
 *
 * Ce module décide et journalise ; il ne PROUVE PAS qu'un disque réel s'ouvre : cela exige TPM 2.0, démarrage sécurisé et deux
 * Tang sur le matériel du MOA (non vérifié, ENG-07 ; infra/grappe/chiffrement-disques.md).
 */

/** E-04 pt 2 : registre de mesure du démarrage sécurisé, et banque. */
export const PCR_NOEUD = '7';
export const PCR_SOCLE = '7';
export const PCR_SOCLE_IMAGE_UNIFIEE = '7,11';
export const BANQUE_PCR = 'sha256';
/** E-04 pt 5 : 128 bits par nœud. */
export const REPLI_OCTETS = 16;
export const REPLI_PARTS = PARTS; // 5
export const REPLI_SEUIL = SEUIL; // 3

export interface PinTpm2 {
  readonly pcr_bank?: string;
  readonly pcr_ids?: string;
}
export interface PinTang {
  readonly url: string;
}
/** Configuration Clevis (sss) : `pins` associe un nom de pin à une configuration ou à une liste de configurations. */
export interface ConfigSss {
  readonly t?: number;
  readonly pins: Readonly<Record<string, unknown>>;
}

/** Ce qui est disponible au démarrage : TPM présent ET registres conformes à ceux du scellement ; Tang qui répondent. */
export interface Disponibilite {
  readonly tpm: boolean;
  readonly tang: ReadonlySet<string>;
}

/** Partage clevis : chaque pin (et chaque élément d'une liste) est une part ; `sss` imbriqué est une part qui en contient d'autres. */
function parts(pins: Readonly<Record<string, unknown>>): { nom: string; conf: unknown }[] {
  const sortie: { nom: string; conf: unknown }[] = [];
  for (const [nom, conf] of Object.entries(pins)) {
    if (Array.isArray(conf)) for (const c of conf) sortie.push({ nom, conf: c });
    else sortie.push({ nom, conf });
  }
  return sortie;
}

/** Vrai si la politique ouvre le disque avec cette disponibilité (évaluation, pas lecture de la forme). */
export function ouvre(p: ConfigSss, d: Disponibilite): boolean {
  // Sans « t » (pin nue, ex. le socle) toutes les pins sont exigées ; un « t » invalide n'est jamais satisfait (échec fermé).
  const seuil =
    p.t === undefined
      ? parts(p.pins).length
      : typeof p.t === 'number' && Number.isInteger(p.t) && p.t >= 1
        ? p.t
        : Number.POSITIVE_INFINITY;
  let ok = 0;
  for (const { nom, conf } of parts(p.pins)) {
    const c = (conf ?? {}) as Record<string, unknown>;
    if (nom === 'tpm2') {
      if (d.tpm) ok++;
    } else if (nom === 'tang') {
      if (typeof c['url'] === 'string' && d.tang.has(c['url'])) ok++;
    } else if (nom === 'sss') {
      if (ouvre(c as unknown as ConfigSss, d)) ok++;
    }
    // Pin inconnu : jamais satisfait (échec fermé).
  }
  return ok >= seuil;
}

/** Repli E-04 pt 1 (imbrication refusée par la version figée) : deux liaisons LUKS2 {tpm2 + Tang X} ; une suffit. */
export function ouvreLiaisons(liaisons: readonly ConfigSss[], d: Disponibilite): boolean {
  return liaisons.some((l) => ouvre(l, d));
}

const tpm2 = (pcr: string): PinTpm2 => ({ pcr_bank: BANQUE_PCR, pcr_ids: pcr });

/** E-04 pt 1 : politique d'un nœud de grappe. Au moins deux Tang (deux socles par site, AUT-01). */
export function politiqueNoeud(tangs: readonly string[]): ConfigSss {
  if (new Set(tangs).size < 2) throw new RangeError('E-04 : au moins deux serveurs Tang distincts');
  return {
    t: 2,
    pins: { tpm2: tpm2(PCR_NOEUD), sss: { t: 1, pins: { tang: tangs.map((url) => ({ url })) } } },
  };
}
export function liaisonsRepliNoeud(tangs: readonly string[]): ConfigSss[] {
  if (new Set(tangs).size < 2) throw new RangeError('E-04 : au moins deux serveurs Tang distincts');
  return tangs.map((url) => ({ t: 2, pins: { tpm2: tpm2(PCR_NOEUD), tang: { url } } }));
}
/** E-04 pt 4 : le socle est déverrouillé par le TPM seul. */
export function politiqueSocle(imageUnifiee: boolean): ConfigSss {
  return { pins: { tpm2: tpm2(imageUnifiee ? PCR_SOCLE_IMAGE_UNIFIEE : PCR_SOCLE) } };
}

const toutesDispos = (tangs: readonly string[], tpm: boolean): Disponibilite => ({ tpm, tang: new Set(tangs) });

/** URL de tous les Tang cités par une politique. */
export function tangsDe(p: ConfigSss): string[] {
  const urls: string[] = [];
  for (const { nom, conf } of parts(p.pins)) {
    const c = (conf ?? {}) as Record<string, unknown>;
    if (nom === 'tang' && typeof c['url'] === 'string') urls.push(c['url']);
    if (nom === 'sss') urls.push(...tangsDe(c as unknown as ConfigSss));
  }
  return urls;
}
/** Configurations de la pin tpm2 de la politique (à toute profondeur). */
function tpmsDe(p: ConfigSss): PinTpm2[] {
  const sortie: PinTpm2[] = [];
  for (const { nom, conf } of parts(p.pins)) {
    if (nom === 'tpm2') sortie.push((conf as PinTpm2 | null) ?? {});
    if (nom === 'sss') sortie.push(...tpmsDe(conf as ConfigSss));
  }
  return sortie;
}

/**
 * Violations de la politique d'un NŒUD (liste vide : conforme à E-04). Par propriété :
 *  - sans TPM, aucun jeu de Tang, même tous joignables, n'ouvre ;
 *  - avec TPM et un seul Tang, ou avec TPM et aucun Tang, l'ouverture suit « TPM ET au moins un Tang » ;
 *  - registre PCR 7 de la banque sha256, aucun autre (un autre registre bloquerait la mise à jour du noyau).
 */
export function verifierPolitiqueNoeud(p: ConfigSss): string[] {
  const v: string[] = [];
  const tangs = [...new Set(tangsDe(p))];
  if (tangs.length < 2) v.push('MOINS_DE_DEUX_TANG');
  if (ouvre(p, toutesDispos(tangs, false))) v.push('OUVRE_SANS_TPM');
  if (!ouvre(p, toutesDispos(tangs, true))) v.push('FERMEE_AVEC_TPM_ET_TANG');
  for (const t of tangs) if (!ouvre(p, toutesDispos([t], true))) v.push('UN_TANG_NE_SUFFIT_PAS');
  if (tangs.length > 0 && ouvre(p, toutesDispos([], true))) v.push('OUVRE_SANS_TANG');
  const tpms = tpmsDe(p);
  if (tpms.length === 0) v.push('TPM_ABSENT_DE_LA_POLITIQUE');
  for (const t of tpms) {
    if (t.pcr_bank !== BANQUE_PCR) v.push('BANQUE_PCR_INATTENDUE');
    if (t.pcr_ids !== PCR_NOEUD) v.push('PCR_INATTENDU');
  }
  return [...new Set(v)];
}
/** Même contrôle pour les deux liaisons du repli d'imbrication. */
export function verifierLiaisonsNoeud(l: readonly ConfigSss[]): string[] {
  const v: string[] = [];
  const tangs = [...new Set(l.flatMap(tangsDe))];
  if (tangs.length < 2) v.push('MOINS_DE_DEUX_TANG');
  if (ouvreLiaisons(l, toutesDispos(tangs, false))) v.push('OUVRE_SANS_TPM');
  for (const t of tangs) if (!ouvreLiaisons(l, toutesDispos([t], true))) v.push('UN_TANG_NE_SUFFIT_PAS');
  if (ouvreLiaisons(l, toutesDispos([], true))) v.push('OUVRE_SANS_TANG');
  for (const x of l.flatMap(tpmsDe)) if (x.pcr_bank !== BANQUE_PCR || x.pcr_ids !== PCR_NOEUD) v.push('PCR_INATTENDU');
  return [...new Set(v)];
}
/** Politique d'un SOCLE : TPM seul, jamais de Tang (les deux socles s'attendraient après coupure totale). */
export function verifierPolitiqueSocle(p: ConfigSss, imageUnifiee: boolean): string[] {
  const v: string[] = [];
  if (tangsDe(p).length > 0) v.push('TANG_SUR_LE_SOCLE');
  if (ouvre(p, toutesDispos([], false))) v.push('OUVRE_SANS_TPM');
  if (!ouvre(p, toutesDispos([], true))) v.push('FERMEE_AVEC_TPM');
  const attendu = imageUnifiee ? PCR_SOCLE_IMAGE_UNIFIEE : PCR_SOCLE;
  for (const t of tpmsDe(p)) {
    if (t.pcr_bank !== BANQUE_PCR) v.push('BANQUE_PCR_INATTENDUE');
    if (t.pcr_ids !== attendu) v.push('PCR_INATTENDU');
  }
  return [...new Set(v)];
}

/** Contexte mesuré au démarrage d'une machine. */
export interface ContexteDemarrage {
  readonly tpmPresent: boolean;
  readonly demarrageSecurise: boolean;
  /** Valeurs des registres PCR mesurées maintenant, et scellées à la liaison (par numéro). */
  readonly pcrMesures: Readonly<Record<number, string>>;
  readonly pcrScelles: Readonly<Record<number, string>>;
  /** Tang démarrés ET joignables depuis cette machine. */
  readonly tangEnMarche: readonly string[];
  /** E-04 pt 3 : Tang n'est joignable que depuis le réseau de gestion. */
  readonly surReseauGestion: boolean;
}
export type MotifRefus =
  'TPM_ABSENT' | 'DEMARRAGE_NON_SECURISE' | 'PCR_DIFFERENT' | 'AUCUN_TANG_JOIGNABLE' | 'POLITIQUE_NON_SATISFAITE';
export type Decision =
  { readonly issue: 'ouvert' } | { readonly issue: 'refus'; readonly motifs: readonly MotifRefus[] };

const numeros = (pcrIds: string | undefined): number[] =>
  (pcrIds ?? '')
    .split(',')
    .map((s) => Number(s))
    .filter((n) => Number.isInteger(n));

/**
 * Décision de déverrouillage d'une machine : le TPM n'est « disponible » que si présent, démarrage sécurisé actif et registres
 * choisis par la POLITIQUE (pas d'autres) identiques à ceux du scellement. Les Tang ne comptent que depuis le réseau de gestion.
 * Un refus ne déclenche rien tout seul : le repli de Shamir est un geste humain journalisé (`reconstituerRepli`).
 */
export function decider(p: ConfigSss, c: ContexteDemarrage): Decision {
  const motifs: MotifRefus[] = [];
  if (!c.tpmPresent) motifs.push('TPM_ABSENT');
  if (c.tpmPresent && !c.demarrageSecurise) motifs.push('DEMARRAGE_NON_SECURISE');
  const registres = [...new Set(tpmsDe(p).flatMap((t) => numeros(t.pcr_ids)))];
  const conformes =
    registres.length > 0 &&
    registres.every((n) => c.pcrMesures[n] !== undefined && c.pcrMesures[n] === c.pcrScelles[n]);
  if (c.tpmPresent && c.demarrageSecurise && !conformes) motifs.push('PCR_DIFFERENT');
  const tang = c.surReseauGestion ? c.tangEnMarche : [];
  const urls = tangsDe(p);
  if (urls.length > 0 && !urls.some((u) => tang.includes(u))) motifs.push('AUCUN_TANG_JOIGNABLE');
  const tpmOk = c.tpmPresent && c.demarrageSecurise && conformes;
  if (ouvre(p, { tpm: tpmOk, tang: new Set(tang) })) return { issue: 'ouvert' };
  if (motifs.length === 0) motifs.push('POLITIQUE_NON_SATISFAITE');
  return { issue: 'refus', motifs };
}

// ─── Repli de Shamir (AUT-05, E-04 pt 5, SEC-14) ────────────────────────────────────────────────────────────────

/** Nouvelle phrase de passe de 128 bits et ses 5 parts (3 suffisent). À remettre aux détenteurs ; jamais conservées ici. */
export function creerRepli(): { passphrase: Buffer; parts: Buffer[] } {
  const passphrase = randomBytes(REPLI_OCTETS);
  return { passphrase, parts: partager(passphrase, REPLI_PARTS, REPLI_SEUIL) };
}

/** Reconstitue la phrase de passe : au moins 3 parts distinctes, de la bonne longueur (sinon l'interpolation rendrait une valeur fausse). */
export function reconstituerRepli(partsPresentees: readonly Buffer[]): Buffer {
  const xs = new Set(partsPresentees.map((p) => p[0]));
  if (xs.size < REPLI_SEUIL || xs.size !== partsPresentees.length)
    throw new ErreurMetier('REPLI_PARTS_INSUFFISANTES', 403, `le repli exige ${String(REPLI_SEUIL)} parts distinctes`);
  if (partsPresentees.some((p) => p.length !== REPLI_OCTETS + 1))
    throw new ErreurMetier('REPLI_PART_INVALIDE', 403, 'part de longueur inattendue');
  return reconstituer(partsPresentees);
}

export interface DepsRepli {
  readonly emettre: (niveau: 'critique' | 'alerte', message: string, champs: Record<string, unknown>) => void;
}

/**
 * SEC-14, AUT-05 : reconstitue la phrase de passe d'un nœud ET journalise l'usage (qui, quel nœud, combien de parts : jamais les
 * parts). L'usage reste « à renouveler » (alerte) jusqu'à `renouvelerRepli`. Le journal est écrit AVANT que la phrase de passe
 * ne soit rendue : un usage non journalisé n'existe pas.
 */
export async function utiliserRepli(
  pool: pg.Pool,
  demande: { readonly noeud: string; readonly auteur: string; readonly parts: readonly Buffer[] },
  deps: DepsRepli,
): Promise<Buffer> {
  const phrase = reconstituerRepli(demande.parts);
  await transaction(pool, async (c) => {
    await c.query('INSERT INTO deverrouillage_repli (noeud, auteur, parts_presentees) VALUES ($1, $2, $3)', [
      demande.noeud,
      demande.auteur,
      demande.parts.length,
    ]);
    await auditer(c, {
      auteur: demande.auteur,
      action: 'deverrouillage.repli_utilise',
      ressource: `noeud/${demande.noeud}`,
      apres: { parts: demande.parts.length },
    });
  });
  deps.emettre(
    'critique',
    `Repli de Shamir utilisé sur ${demande.noeud} : la phrase de passe est à renouveler (AUT-05, E-04 pt 5)`,
    {
      noeud: demande.noeud,
    },
  );
  return phrase;
}

/** Nœuds dont le repli a servi sans être renouvelé (alimente l'alerte). */
export async function reposARenouveler(pool: pg.Pool): Promise<string[]> {
  const r = await pool.query<{ noeud: string }>(
    'SELECT DISTINCT noeud FROM deverrouillage_repli WHERE renouvele_le IS NULL ORDER BY noeud',
  );
  return r.rows.map((l) => l.noeud);
}

/**
 * E-04 pt 5 : renouvelle la phrase de passe d'un nœud APRÈS usage. `appliquer` remplace l'emplacement LUKS2 du repli par la
 * nouvelle phrase (sur le nœud) ; s'il échoue, rien n'est marqué renouvelé et l'erreur remonte (l'usage reste à renouveler).
 * Rend les 5 nouvelles parts, à remettre aux détenteurs (jamais conservées).
 */
export async function renouvelerRepli(
  pool: pg.Pool,
  noeud: string,
  auteur: string,
  appliquer: (nouvellePassphrase: Buffer) => Promise<void>,
): Promise<Buffer[]> {
  const { passphrase, parts: nouvelles } = creerRepli();
  await appliquer(passphrase);
  await transaction(pool, async (c) => {
    await c.query('UPDATE deverrouillage_repli SET renouvele_le = now() WHERE noeud = $1 AND renouvele_le IS NULL', [
      noeud,
    ]);
    await auditer(c, { auteur, action: 'deverrouillage.repli_renouvele', ressource: `noeud/${noeud}` });
  });
  return nouvelles;
}
