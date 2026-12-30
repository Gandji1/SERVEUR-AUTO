import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';
import {
  domaineDe,
  ErreurPont,
  reecrireEntrant,
  reecrireSortant,
  TAILLE_MAX_OCTETS,
  type MotifPont,
} from './pont-courriel-message.js';

/**
 * D33, E-36 (SVC-07, SVC-11, SVC-12, SVC-13) — pont de courriel vers l'extérieur, côté logiciel.
 *
 * Le pont est DÉSACTIVÉ et ÉCHOUE FERMÉ : rien ne se dépose, ne part ni n'entre tant que
 *  1. la configuration du MOA est complète (domaine du relais, machine du relais, relais média — aucune valeur par
 *     défaut — plus le sélecteur et la référence de la clé DKIM, fournis à l'exécution, et le proxy de sortie) ;
 *  2. le service « bridge » est ACTIF dans la région (SVC-13) — verrou D33 (migration 0087, `BRIDGE_LOCKED`) que
 *     seule une migration décidée par le MOA lève ;
 *  3. aucun arrêt n'est en vigueur (global ou de l'organisation) ;
 *  4. l'organisation est activée, avec un quota quotidien posé par l'opérateur.
 * Aucun composant externe n'est choisi ici : l'envoi passe par une interface (`PorteRelais`), le relais réel étant
 * la machine du MOA désignée par la configuration (docs/exploitation/pont-courriel.md).
 */

export interface ConfigurationPont {
  /** Domaine des alias externes (E-36 : « <relais-mail> »). Fourni par le MOA, sans valeur par défaut. */
  readonly domaineRelais?: string;
  /** Machine du relais : `hôte:port` (hôte = nom DNS pleinement qualifié). Fournie par le MOA. */
  readonly machineRelais?: string;
  /** Relais média (TURN/SFU) : identifiant fourni par le MOA ; le pont de courriel ne l'utilise pas. */
  readonly relaisMedia?: string;
  readonly dkimSelecteur?: string;
  /** RÉFÉRENCE à la clé privée DKIM (chemin d'un fichier fourni à l'exécution) : jamais la clé. */
  readonly dkimCle?: string;
  /** Proxy de sortie (SVC-11) : `hôte:port` du port attribué à l'application du pont. */
  readonly proxy?: string;
  readonly dmarcPolitique?: 'none' | 'quarantine' | 'reject';
  readonly dmarcRapports?: string;
}

const NOM_DNS = /^(?=.{3,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const HOTE_PORT = /^([a-z0-9.-]{3,253}):([0-9]{1,5})$/;

/** `hôte:port` d'un nom DNS pleinement qualifié (ou d'une adresse IPv4 si demandé) ; undefined si mal formé. */
export function hotePort(v: string | undefined, adresseIpv4 = false): { hote: string; port: number } | undefined {
  const m = HOTE_PORT.exec(v ?? '');
  const hote = m?.[1];
  const port = Number(m?.[2]);
  if (hote === undefined || !(port >= 1 && port <= 65535)) return undefined;
  const ipv4 = /^(?:(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})\.){3}(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})$/.test(hote);
  if (ipv4 ? !adresseIpv4 : !NOM_DNS.test(hote) || /^[0-9.]+$/.test(hote)) return undefined;
  return { hote, port };
}

/** Éléments de configuration absents OU mal formés ; vide seulement si tout est fourni (échec fermé sinon). */
export function elementsManquants(c: ConfigurationPont | undefined): string[] {
  const m: string[] = [];
  if (c === undefined) return ['domaineRelais', 'machineRelais', 'relaisMedia', 'dkimSelecteur', 'dkimCle', 'proxy'];
  if (c.domaineRelais === undefined || !NOM_DNS.test(c.domaineRelais) || /^[0-9.]+$/.test(c.domaineRelais))
    m.push('domaineRelais');
  if (hotePort(c.machineRelais) === undefined) m.push('machineRelais');
  if (c.relaisMedia === undefined || c.relaisMedia.trim() === '' || c.relaisMedia.length > 300) m.push('relaisMedia');
  if (c.dkimSelecteur === undefined || !/^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/.test(c.dkimSelecteur))
    m.push('dkimSelecteur');
  if (c.dkimCle === undefined || c.dkimCle.trim() === '') m.push('dkimCle');
  // Le proxy de sortie est joint par son nom de service ou son adresse IPv4 (réseau interne de la région).
  if (hotePort(c.proxy, true) === undefined) m.push('proxy');
  return m;
}

export type Interrogeable = Pick<pg.Pool, 'query'>;

export interface ContextePont {
  /** Région servie ; le pont d'une région n'écrit et ne lit que ses propres files (INV-08). */
  readonly region: string;
  readonly config: ConfigurationPont;
  /** Le service « bridge » est-il ACTIF dans la région ? Par défaut : lecture de `services_transverses`. */
  readonly serviceActif?: (q: Interrogeable, region: string) => Promise<boolean>;
}

const serviceBridgeActif = async (q: Interrogeable, region: string): Promise<boolean> =>
  (
    await q.query("SELECT 1 FROM services_transverses WHERE code = 'bridge' AND region = $1 AND etat = 'ACTIF'", [
      region,
    ])
  ).rowCount === 1;

/** Fermeture globale du pont dans la région : null seulement si tout est réuni pour qu'il serve. */
export async function motifFermeture(q: Interrogeable, ctx: ContextePont): Promise<MotifPont | null> {
  if (elementsManquants(ctx.config).length > 0) return 'CONFIG_ABSENTE';
  if (!(await (ctx.serviceActif ?? serviceBridgeActif)(q, ctx.region))) return 'SERVICE_INACTIF';
  const a = await q.query(
    'SELECT 1 FROM pont_courriel_arrets WHERE region = $1 AND organisation_id IS NULL AND leve_le IS NULL',
    [ctx.region],
  );
  return a.rowCount === 1 ? 'ARRET_URGENCE' : null;
}

/** Fermeture pour une organisation : arrêt d'abus en vigueur ou organisation non activée. */
export async function motifFermetureOrganisation(
  q: Interrogeable,
  ctx: ContextePont,
  organisationId: string,
): Promise<MotifPont | null> {
  const a = await q.query(
    'SELECT 1 FROM pont_courriel_arrets WHERE region = $1 AND organisation_id = $2 AND leve_le IS NULL',
    [ctx.region, organisationId],
  );
  if (a.rowCount === 1) return 'ARRET_ORGANISATION';
  const o = await q.query<{ actif: boolean }>(
    'SELECT actif FROM pont_courriel_organisations WHERE organisation_id = $1',
    [organisationId],
  );
  return o.rows[0]?.actif === true ? null : 'ORGANISATION_INACTIVE';
}

// ── Journal (SVC-11) ─────────────────────────────────────────────────────────────────────────────────────────────

/** Motifs de refus propres au récepteur SMTP entrant (infra/pont-courriel-entrant.ts), avant tout routage. */
export type MotifRecepteur =
  | 'DEBIT_DEPASSE'
  | 'TROP_DE_DESTINATAIRES'
  | 'AUTHENTICITE_ECHEC'
  | 'TLS_EXIGE'
  | 'SESSION_EXPIREE'
  | 'TRANSFERT_INTERROMPU';

interface EntreeJournal {
  readonly direction: 'SORTANT' | 'ENTRANT';
  readonly decision: 'ACCEPTE' | 'REFUSE' | 'REJEU' | 'ENVOYE' | 'REPORTE' | 'ECHEC' | 'ANNULE' | 'LIVRE';
  readonly motif?: MotifPont | MotifRecepteur;
  readonly organisationId?: string;
  readonly aliasLocal?: string;
  readonly sortantId?: string;
  readonly messageId?: string;
  readonly domaines?: readonly string[];
  readonly nbDestinataires?: number;
  readonly octets?: number;
}

/** Une ligne par événement : jamais le corps, l'objet, une adresse de destinataire ni l'adresse interne. */
async function journaliser(q: Interrogeable, e: EntreeJournal): Promise<void> {
  await q.query(
    `INSERT INTO pont_courriel_journal (direction, decision, motif, organisation_id, alias_local, sortant_id, message_id,
       domaines, nb_destinataires, octets)
     VALUES ($1, $2, $3, (SELECT id FROM organisations WHERE id = $4::uuid), $5, $6, $7, $8::jsonb, $9, $10)`,
    [
      e.direction,
      e.decision,
      e.motif ?? null,
      e.organisationId ?? null,
      e.aliasLocal ?? null,
      e.sortantId ?? null,
      e.messageId ?? null,
      JSON.stringify([...new Set(e.domaines ?? [])].sort()),
      e.nbDestinataires ?? 0,
      e.octets ?? 0,
    ],
  );
}

// ── Alias externes (E-36 n° 1) ───────────────────────────────────────────────────────────────────────────────────

const BOITE = /^[a-z0-9._+-]{1,64}@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+)$/;

/**
 * « user@domaine.<ext> » devient « user.domaine » : la partie locale, un point, puis le domaine privé de sa dernière
 * étiquette (l'extension). Aucune extension n'est codée en dur : c'est toujours la dernière étiquette qui tombe.
 */
export function aliasLocalDe(boite: string): string {
  const m = BOITE.exec(boite.toLowerCase());
  const domaine = m?.[1];
  if (domaine === undefined) throw new ErreurMetier('MAILBOX_INVALID', 422, 'adresse de boîte interne invalide');
  const etiquettes = domaine.split('.');
  const alias = `${boite.toLowerCase().slice(0, boite.indexOf('@'))}.${etiquettes.slice(0, -1).join('.')}`;
  if (alias.length > 64) throw new ErreurMetier('ALIAS_TOO_LONG', 422, 'l’alias dépasse 64 caractères');
  return alias;
}

export interface AliasPont {
  readonly id: string;
  readonly organisationId: string;
  readonly boiteInterne: string;
  readonly aliasLocal: string;
  readonly creeLe: Date;
}

interface LigneAlias {
  id: string;
  organisation_id: string;
  boite_interne: string;
  alias_local: string;
  cree_le: Date;
}
const enAlias = (l: LigneAlias): AliasPont => ({
  id: l.id,
  organisationId: l.organisation_id,
  boiteInterne: l.boite_interne,
  aliasLocal: l.alias_local,
  creeLe: l.cree_le,
});
const COL_ALIAS = 'id, organisation_id, boite_interne, alias_local, cree_le';

/** Alias externe d'une boîte interne ; idempotent. Collision d'alias ou boîte d'une autre organisation : 409. */
export async function associerAlias(
  c: Client,
  x: Contexte,
  p: { readonly organisationId: string; readonly boiteInterne: string },
): Promise<{ alias: AliasPont; cree: boolean }> {
  const boite = p.boiteInterne.toLowerCase();
  const aliasLocal = aliasLocalDe(boite);
  const deja = await c.query<LigneAlias>(
    `SELECT ${COL_ALIAS} FROM pont_alias WHERE boite_interne = $1 OR alias_local = $2 FOR UPDATE`,
    [boite, aliasLocal],
  );
  if (deja.rows.length > 0) {
    const l = deja.rows[0];
    if (
      deja.rows.length === 1 &&
      l !== undefined &&
      l.boite_interne === boite &&
      l.organisation_id === p.organisationId
    )
      return { alias: enAlias(l), cree: false };
    throw new ErreurMetier('ALIAS_CONFLICT', 409, 'alias ou boîte déjà associés');
  }
  const o = await c.query('SELECT 1 FROM organisations WHERE id = $1 AND supprime_le IS NULL', [p.organisationId]);
  if (o.rowCount !== 1) throw new ErreurMetier('ORGANISATION_NOT_FOUND', 404, 'organisation introuvable');
  const r = await c.query<LigneAlias>(
    `INSERT INTO pont_alias (organisation_id, boite_interne, alias_local, cree_par) VALUES ($1, $2, $3, $4)
     RETURNING ${COL_ALIAS}`,
    [p.organisationId, boite, aliasLocal, x.auteur],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'pont.alias_associe',
    ressource: `pont/alias/${aliasLocal}`,
    apres: { organisationId: p.organisationId, aliasLocal },
  });
  const l = r.rows[0];
  if (l === undefined) throw new Error('alias non créé');
  return { alias: enAlias(l), cree: true };
}

export async function listerAlias(
  q: Interrogeable,
  f: { organisationId?: string; apres?: string; limite: number },
): Promise<AliasPont[]> {
  const r = await q.query<LigneAlias>(
    `SELECT ${COL_ALIAS} FROM pont_alias WHERE ($1::uuid IS NULL OR organisation_id = $1)
        AND ($2::uuid IS NULL OR id > $2) ORDER BY id LIMIT $3`,
    [f.organisationId ?? null, f.apres ?? null, f.limite],
  );
  return r.rows.map(enAlias);
}

// ── Dépôt d'un courriel sortant (E-36 n° 2, 4, 8) ────────────────────────────────────────────────────────────────

const DESTINATAIRE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export interface DepotSortant {
  readonly organisationId: string;
  readonly boiteInterne: string;
  readonly destinataires: readonly string[];
  readonly message: Buffer;
  /** Clé d'idempotence de l'appelant : le même dépôt rejoué ne crée ni second message ni second envoi (INV-07). */
  readonly cleIdempotence: string;
}

export interface VueSortant {
  readonly id: string;
  readonly organisationId: string;
  readonly messageId: string;
  readonly expediteur: string;
  readonly nbDestinataires: number;
  readonly octets: number;
  readonly etat: 'EN_ATTENTE' | 'EN_COURS' | 'ENVOYE' | 'ECHEC' | 'ANNULE';
  readonly tentatives: number;
  readonly deposeLe: Date;
}

export type ResultatDepot =
  | { readonly issue: 'ACCEPTE' | 'REJEU'; readonly sortant: VueSortant }
  | { readonly issue: 'REFUSE'; readonly motif: MotifPont; readonly detail: string };

interface LigneSortant {
  id: string;
  organisation_id: string;
  message_id: string;
  expediteur: string;
  destinataires: string[];
  octets: number;
  etat: VueSortant['etat'];
  tentatives: number;
  depose_le: Date;
}
const COL_SORTANT = 'id, organisation_id, message_id, expediteur, destinataires, octets, etat, tentatives, depose_le';
const enSortant = (l: LigneSortant): VueSortant => ({
  id: l.id,
  organisationId: l.organisation_id,
  messageId: l.message_id,
  expediteur: l.expediteur,
  nbDestinataires: l.destinataires.length,
  octets: l.octets,
  etat: l.etat,
  tentatives: l.tentatives,
  deposeLe: l.depose_le,
});

/**
 * Dépose un courriel sortant dans la file persistante, ou le refuse en le journalisant. Le refus est un RÉSULTAT, pas
 * une exception : l'appelant valide la transaction pour que le journal du refus survive, puis répond.
 * Ordre : fermeture → rejeu → alias → destinataires → taille → quota → réécriture → écriture.
 */
export async function deposerSortant(
  c: Client,
  ctx: ContextePont,
  p: DepotSortant,
  maintenant: () => Date = () => new Date(),
): Promise<ResultatDepot> {
  const refuser = async (motif: MotifPont, detail: string, e: Partial<EntreeJournal> = {}): Promise<ResultatDepot> => {
    await journaliser(c, {
      direction: 'SORTANT',
      decision: 'REFUSE',
      motif,
      organisationId: p.organisationId,
      nbDestinataires: p.destinataires.length,
      octets: p.message.length,
      ...e,
    });
    return { issue: 'REFUSE', motif, detail };
  };
  const fermeture = await motifFermeture(c, ctx);
  if (fermeture !== null) return refuser(fermeture, 'le pont est fermé dans cette région');
  // Verrou de la ligne d'organisation : les dépôts d'une même organisation se suivent (quota exact, sans course).
  const org = await c.query<{ actif: boolean; quota_jour: number }>(
    'SELECT actif, quota_jour FROM pont_courriel_organisations WHERE organisation_id = $1 FOR UPDATE',
    [p.organisationId],
  );
  const arret = await motifFermetureOrganisation(c, ctx, p.organisationId);
  if (arret !== null) return refuser(arret, 'le pont est fermé pour cette organisation');
  const quota = org.rows[0]?.quota_jour ?? 0;

  const rejeu = await c.query<LigneSortant>(
    `SELECT ${COL_SORTANT} FROM pont_sortants WHERE organisation_id = $1 AND cle_idempotence = $2`,
    [p.organisationId, p.cleIdempotence],
  );
  if (rejeu.rows[0] !== undefined) {
    await journaliser(c, {
      direction: 'SORTANT',
      decision: 'REJEU',
      organisationId: p.organisationId,
      sortantId: rejeu.rows[0].id,
      messageId: rejeu.rows[0].message_id,
    });
    return { issue: 'REJEU', sortant: enSortant(rejeu.rows[0]) };
  }

  const al = await c.query<{ id: string; alias_local: string; boite_interne: string }>(
    'SELECT id, alias_local, boite_interne FROM pont_alias WHERE boite_interne = $1 AND organisation_id = $2',
    [p.boiteInterne.toLowerCase(), p.organisationId],
  );
  const alias = al.rows[0];
  if (alias === undefined) return refuser('ALIAS_INCONNU', 'aucun alias externe pour cette boîte');

  const destinataires = [...new Set(p.destinataires.map((d) => d.trim()))];
  if (destinataires.length === 0 || destinataires.some((d) => d.length > 254 || !DESTINATAIRE.test(d)))
    return refuser('DESTINATAIRE_INVALIDE', 'destinataire invalide ou absent');
  const domaineRelais = ctx.config.domaineRelais as string;
  const interne = domaineDe(alias.boite_interne);
  const domaines = destinataires.map(domaineDe);
  if (domaines.some((d) => d === interne || d === domaineRelais || d.endsWith(`.${interne}`)))
    return refuser('DESTINATAIRE_INTERNE', 'un destinataire est interne : le pont ne sert que l’extérieur', {
      aliasLocal: alias.alias_local,
    });
  if (p.message.length < 1 || p.message.length > TAILLE_MAX_OCTETS)
    return refuser('TAILLE', 'taille du message hors limites', { aliasLocal: alias.alias_local, domaines });

  const utilise = await c.query<{ n: string }>(
    `SELECT coalesce(sum(jsonb_array_length(destinataires)), 0) AS n FROM pont_sortants
      WHERE organisation_id = $1 AND depose_le >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    [p.organisationId],
  );
  if (Number(utilise.rows[0]?.n ?? 0) + destinataires.length > quota)
    return refuser('QUOTA_JOUR', 'quota quotidien de l’organisation atteint', {
      aliasLocal: alias.alias_local,
      domaines,
    });

  const messageId = `<${randomUUID()}@${domaineRelais}>`;
  const aliasAdresse = `${alias.alias_local}@${domaineRelais}`;
  let reecrit: Buffer;
  try {
    reecrit = reecrireSortant(p.message, {
      boiteInterne: alias.boite_interne,
      aliasAdresse,
      messageId,
      region: ctx.region,
      aliasLocal: alias.alias_local,
      maintenant: maintenant(),
    });
  } catch (e) {
    if (e instanceof ErreurPont)
      return refuser(e.motif, e.message, { aliasLocal: alias.alias_local, domaines, messageId });
    throw e;
  }
  const r = await c.query<LigneSortant>(
    `INSERT INTO pont_sortants (region, organisation_id, alias_id, cle_idempotence, message_id, expediteur, destinataires,
       octets, message) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9) RETURNING ${COL_SORTANT}`,
    [
      ctx.region,
      p.organisationId,
      alias.id,
      p.cleIdempotence,
      messageId,
      aliasAdresse,
      JSON.stringify(destinataires),
      reecrit.length,
      reecrit,
    ],
  );
  const l = r.rows[0];
  if (l === undefined) throw new Error('message non déposé');
  await journaliser(c, {
    direction: 'SORTANT',
    decision: 'ACCEPTE',
    organisationId: p.organisationId,
    aliasLocal: alias.alias_local,
    sortantId: l.id,
    messageId,
    domaines,
    nbDestinataires: destinataires.length,
    octets: reecrit.length,
  });
  return { issue: 'ACCEPTE', sortant: enSortant(l) };
}

/** Dépôt complet en une transaction (journal du refus compris). */
export const deposer = (
  pool: pg.Pool,
  ctx: ContextePont,
  p: DepotSortant,
  maintenant?: () => Date,
): Promise<ResultatDepot> => transaction(pool, (c) => deposerSortant(c, ctx, p, maintenant));

// ── File d'envoi : reprise, idempotence, retards (E-36 n° 4) ─────────────────────────────────────────────────────

export type IssueRelais =
  | { readonly issue: 'ACCEPTE' }
  | { readonly issue: 'TEMPORAIRE'; readonly code: string }
  | { readonly issue: 'REFUSE'; readonly code: string };

/** Le relais SMTP de la machine du MOA, derrière le proxy de sortie (SVC-11) ; interface, jamais un composant choisi ici. */
export interface PorteRelais {
  envoyer(m: { readonly de: string; readonly a: readonly string[]; readonly message: Buffer }): Promise<IssueRelais>;
}

/** Reprise espacée : 60 s, doublée à chaque essai, plafonnée à 1 h ; 12 essais — valeurs sans source, à fixer par le MOA. */
export const ATTENTE_BASE_S = 60;
export const ATTENTE_MAX_S = 3600;
export const TENTATIVES_MAX = 12;
export const BAIL_S = 300;
export const attenteApres = (tentatives: number): number =>
  Math.min(ATTENTE_MAX_S, ATTENTE_BASE_S * 2 ** Math.max(0, tentatives - 1));

export interface DependancesFile {
  readonly relais: PorteRelais;
  /** Signature DKIM du message, avec la clé fournie à l'exécution ; lève ErreurPont si la clé est absente ou faible. */
  readonly signer: (message: Buffer) => Buffer;
  readonly lot?: number;
}

export interface BilanFile {
  readonly envoyes: number;
  readonly reportes: number;
  readonly echecs: number;
  /** Messages laissés en file parce que le pont (ou l'organisation) est fermé : rien n'est perdu ni envoyé. */
  readonly retenus: number;
  readonly ferme: MotifPont | null;
}

interface Reclame {
  id: string;
  organisation_id: string;
  message_id: string;
  expediteur: string;
  destinataires: string[];
  octets: number;
  message: Buffer;
  tentatives: number;
  alias_local: string;
}

/**
 * Un tour du réconciliateur. Fermé : aucun accès à la file (rien n'est réclamé). Sinon : réclame un lot avec un bail,
 * (re)prend les messages dont le bail a expiré après un arrêt brutal, relit la fermeture AVANT chaque envoi (arrêt
 * immédiat), signe, envoie par le relais, et ne marque ENVOYE qu'après l'accusé du relais. Un message déjà ENVOYE n'est
 * jamais réclamé : le rejeu ne renvoie rien (INV-07). Fenêtre résiduelle, documentée : un arrêt entre l'accusé du
 * relais et l'écriture ENVOYE renverra ce message (au moins une fois), avec le même Message-ID.
 */
export async function traiterFile(pool: pg.Pool, ctx: ContextePont, d: DependancesFile): Promise<BilanFile> {
  const ferme = await motifFermeture(pool, ctx);
  if (ferme !== null) return { envoyes: 0, reportes: 0, echecs: 0, retenus: 0, ferme };
  const lot = await pool.query<Reclame>(
    `WITH a AS (
       SELECT id FROM pont_sortants
        WHERE region = $1 AND ((etat = 'EN_ATTENTE' AND prochaine_tentative <= now())
                            OR (etat = 'EN_COURS' AND bail_jusqua < now()))
        ORDER BY prochaine_tentative LIMIT $2 FOR UPDATE SKIP LOCKED)
     UPDATE pont_sortants s SET etat = 'EN_COURS', bail_jusqua = now() + make_interval(secs => $3),
            tentatives = s.tentatives + 1, maj_le = now()
       FROM a, pont_alias al
      WHERE s.id = a.id AND al.id = s.alias_id
      RETURNING s.id, s.organisation_id, s.message_id, s.expediteur, s.destinataires, s.octets, s.message,
                s.tentatives, al.alias_local`,
    [ctx.region, d.lot ?? 20, BAIL_S],
  );
  let envoyes = 0;
  let reportes = 0;
  let echecs = 0;
  let retenus = 0;
  let fermeApres: MotifPont | null = null;
  const relacher = async (m: Reclame): Promise<void> => {
    await pool.query(
      `UPDATE pont_sortants SET etat = 'EN_ATTENTE', bail_jusqua = NULL, tentatives = GREATEST(tentatives - 1, 0),
              prochaine_tentative = now() + make_interval(secs => $2), maj_le = now()
        WHERE id = $1 AND etat = 'EN_COURS'`,
      [m.id, ATTENTE_BASE_S],
    );
    retenus++;
  };
  for (const m of lot.rows) {
    // Arrêt immédiat : la fermeture est relue juste avant chaque envoi, pas une fois par lot.
    const g = (await motifFermeture(pool, ctx)) ?? (await motifFermetureOrganisation(pool, ctx, m.organisation_id));
    if (g !== null) {
      fermeApres = g;
      await relacher(m);
      continue;
    }
    const domaines = m.destinataires.map(domaineDe);
    const base = {
      direction: 'SORTANT' as const,
      organisationId: m.organisation_id,
      aliasLocal: m.alias_local,
      sortantId: m.id,
      messageId: m.message_id,
      domaines,
      nbDestinataires: m.destinataires.length,
      octets: m.octets,
    };
    let signe: Buffer;
    try {
      signe = d.signer(m.message);
    } catch (e) {
      if (!(e instanceof ErreurPont)) throw e;
      fermeApres = e.motif;
      await relacher(m);
      continue;
    }
    let issue: IssueRelais;
    try {
      issue = await d.relais.envoyer({ de: m.expediteur, a: m.destinataires, message: signe });
    } catch {
      issue = { issue: 'TEMPORAIRE', code: 'RELAIS_INDISPONIBLE' };
    }
    if (issue.issue === 'ACCEPTE') {
      await transaction(pool, async (c) => {
        const r = await c.query(
          `UPDATE pont_sortants SET etat = 'ENVOYE', message = NULL, bail_jusqua = NULL, dernier_motif = NULL,
                  envoye_le = now(), maj_le = now() WHERE id = $1 AND etat = 'EN_COURS'`,
          [m.id],
        );
        if (r.rowCount === 1) await journaliser(c, { ...base, decision: 'ENVOYE' });
      });
      envoyes++;
    } else if (issue.issue === 'TEMPORAIRE' && m.tentatives < TENTATIVES_MAX) {
      await transaction(pool, async (c) => {
        const r = await c.query(
          `UPDATE pont_sortants SET etat = 'EN_ATTENTE', bail_jusqua = NULL, dernier_motif = 'RELAIS_INDISPONIBLE',
                  prochaine_tentative = now() + make_interval(secs => $2), maj_le = now()
            WHERE id = $1 AND etat = 'EN_COURS'`,
          [m.id, attenteApres(m.tentatives)],
        );
        if (r.rowCount === 1) await journaliser(c, { ...base, decision: 'REPORTE', motif: 'RELAIS_INDISPONIBLE' });
      });
      reportes++;
    } else {
      const motif: MotifPont = issue.issue === 'REFUSE' ? 'RELAIS_REFUSE' : 'TENTATIVES_EPUISEES';
      await transaction(pool, async (c) => {
        const r = await c.query(
          `UPDATE pont_sortants SET etat = 'ECHEC', message = NULL, bail_jusqua = NULL, dernier_motif = $2, maj_le = now()
            WHERE id = $1 AND etat = 'EN_COURS'`,
          [m.id, motif],
        );
        if (r.rowCount === 1) await journaliser(c, { ...base, decision: 'ECHEC', motif });
      });
      echecs++;
    }
  }
  return { envoyes, reportes, echecs, retenus, ferme: fermeApres };
}

// ── Réglages : organisations, arrêts, abus ───────────────────────────────────────────────────────────────────────

export interface ReglageOrganisation {
  readonly organisationId: string;
  readonly actif: boolean;
  readonly quotaJour: number;
}

/** Active le pont pour une organisation, avec son quota quotidien (destinataires par jour UTC) : aucune valeur par défaut. */
export async function activerOrganisation(
  c: Client,
  x: Contexte,
  p: { readonly organisationId: string; readonly quotaJour: number; readonly motif?: string },
): Promise<ReglageOrganisation> {
  if (!Number.isInteger(p.quotaJour) || p.quotaJour < 1)
    throw new ErreurMetier('VALIDATION_FAILED', 400, 'quotaJour : entier positif exigé');
  const o = await c.query('SELECT 1 FROM organisations WHERE id = $1 AND supprime_le IS NULL', [p.organisationId]);
  if (o.rowCount !== 1) throw new ErreurMetier('ORGANISATION_NOT_FOUND', 404, 'organisation introuvable');
  await c.query(
    `INSERT INTO pont_courriel_organisations (organisation_id, actif, quota_jour, motif, decide_par)
     VALUES ($1, true, $2, $3, $4)
     ON CONFLICT (organisation_id) DO UPDATE SET actif = true, quota_jour = EXCLUDED.quota_jour,
       motif = EXCLUDED.motif, decide_par = EXCLUDED.decide_par, decide_le = now(), maj_le = now()`,
    [p.organisationId, p.quotaJour, p.motif ?? null, x.auteur],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'pont.organisation_activee',
    ressource: `pont/organisation/${p.organisationId}`,
    apres: { quotaJour: p.quotaJour },
  });
  return { organisationId: p.organisationId, actif: true, quotaJour: p.quotaJour };
}

/** Désactive le pont pour une organisation : ses messages en file restent en file (retenus), rien ne part. */
export async function desactiverOrganisation(
  c: Client,
  x: Contexte,
  p: { readonly organisationId: string; readonly motif?: string },
): Promise<ReglageOrganisation> {
  const r = await c.query<{ quota_jour: number }>(
    `UPDATE pont_courriel_organisations SET actif = false, motif = $2, decide_par = $3, decide_le = now(), maj_le = now()
      WHERE organisation_id = $1 RETURNING quota_jour`,
    [p.organisationId, p.motif ?? null, x.auteur],
  );
  const l = r.rows[0];
  if (l === undefined) throw new ErreurMetier('BRIDGE_ORG_NOT_ENABLED', 404, 'organisation non activée sur le pont');
  await auditer(c, {
    auteur: x.auteur,
    action: 'pont.organisation_desactivee',
    ressource: `pont/organisation/${p.organisationId}`,
    apres: { actif: false },
  });
  return { organisationId: p.organisationId, actif: false, quotaJour: l.quota_jour };
}

export interface ArretPont {
  readonly id: string;
  readonly organisationId: string | null;
  readonly motif: string;
  readonly decideLe: Date;
}

/**
 * Arrêt immédiat. Global (sans organisation) : plus rien ne part dans la région, la file est retenue. Pour une
 * organisation (abus) : l'organisation est arrêtée ET ses messages à envoyer sont ANNULÉS et effacés, journalisés.
 */
export async function arreter(
  c: Client,
  x: Contexte,
  ctx: ContextePont,
  p: { readonly organisationId?: string; readonly motif: string },
): Promise<{ arret: ArretPont; annules: number }> {
  if (p.motif.trim().length < 10)
    throw new ErreurMetier('VALIDATION_FAILED', 400, 'motif écrit de 10 caractères au moins');
  const org = p.organisationId ?? null;
  const ex = await c.query<{ id: string; motif: string; decide_le: Date }>(
    `SELECT id, motif, decide_le FROM pont_courriel_arrets
      WHERE region = $1 AND organisation_id IS NOT DISTINCT FROM $2 AND leve_le IS NULL`,
    [ctx.region, org],
  );
  let arret = ex.rows[0];
  if (arret === undefined) {
    const r = await c.query<{ id: string; motif: string; decide_le: Date }>(
      `INSERT INTO pont_courriel_arrets (region, organisation_id, motif, decide_par) VALUES ($1, $2, $3, $4)
       RETURNING id, motif, decide_le`,
      [ctx.region, org, p.motif, x.auteur],
    );
    arret = r.rows[0];
    await auditer(c, {
      auteur: x.auteur,
      action: org === null ? 'pont.arret_global' : 'pont.arret_organisation',
      ressource: org === null ? 'pont' : `pont/organisation/${org}`,
      apres: { region: ctx.region },
    });
  }
  if (arret === undefined) throw new Error('arrêt non écrit');
  let annules = 0;
  if (org !== null) {
    const a = await c.query<{
      id: string;
      message_id: string;
      destinataires: string[];
      octets: number;
      alias_local: string;
    }>(
      `UPDATE pont_sortants s SET etat = 'ANNULE', message = NULL, bail_jusqua = NULL, dernier_motif = 'ABUS', maj_le = now()
         FROM pont_alias al
        WHERE s.alias_id = al.id AND s.organisation_id = $1 AND s.region = $2 AND s.etat IN ('EN_ATTENTE', 'EN_COURS')
        RETURNING s.id, s.message_id, s.destinataires, s.octets, al.alias_local`,
      [org, ctx.region],
    );
    for (const m of a.rows)
      await journaliser(c, {
        direction: 'SORTANT',
        decision: 'ANNULE',
        motif: 'ABUS',
        organisationId: org,
        aliasLocal: m.alias_local,
        sortantId: m.id,
        messageId: m.message_id,
        domaines: m.destinataires.map(domaineDe),
        nbDestinataires: m.destinataires.length,
        octets: m.octets,
      });
    annules = a.rows.length;
  }
  return { arret: { id: arret.id, organisationId: org, motif: arret.motif, decideLe: arret.decide_le }, annules };
}

/** Lève l'arrêt en vigueur (global ou d'une organisation) ; les messages retenus reprennent, les annulés restent annulés. */
export async function lever(
  c: Client,
  x: Contexte,
  ctx: ContextePont,
  p: { readonly organisationId?: string },
): Promise<{ leve: boolean }> {
  const r = await c.query(
    `UPDATE pont_courriel_arrets SET leve_par = $3, leve_le = now()
      WHERE region = $1 AND organisation_id IS NOT DISTINCT FROM $2 AND leve_le IS NULL`,
    [ctx.region, p.organisationId ?? null, x.auteur],
  );
  if (r.rowCount === 1)
    await auditer(c, {
      auteur: x.auteur,
      action: p.organisationId === undefined ? 'pont.reprise_globale' : 'pont.reprise_organisation',
      ressource: p.organisationId === undefined ? 'pont' : `pont/organisation/${p.organisationId}`,
      apres: { region: ctx.region },
    });
  return { leve: r.rowCount === 1 };
}

// ── Courrier entrant : réponses routées vers la boîte interne (E-36 n° 3) ────────────────────────────────────────

/** Remise dans la boîte interne : à brancher sur le serveur de courriel interne (T5-03, ADR-48), non livré ici. */
export interface LivraisonInterne {
  livrer(m: { readonly boiteInterne: string; readonly message: Buffer }): Promise<void>;
}

export type ResultatEntrant =
  | { readonly issue: 'LIVRE'; readonly organisationId: string }
  | { readonly issue: 'REFUSE'; readonly motif: MotifPont };

/**
 * Une réponse externe adressée à un alias est remise dans la boîte interne d'origine, sans que l'expéditeur externe
 * voie jamais cette boîte. Pont fermé, organisation fermée ou alias inconnu : refus journalisé, rien n'est remis.
 */
export async function routerEntrant(
  pool: pg.Pool,
  ctx: ContextePont,
  livraison: LivraisonInterne,
  p: { readonly destinataire: string; readonly expediteur: string; readonly message: Buffer },
): Promise<ResultatEntrant> {
  const refuse = async (motif: MotifPont, organisationId?: string): Promise<ResultatEntrant> => {
    await journaliser(pool, {
      direction: 'ENTRANT',
      decision: 'REFUSE',
      motif,
      ...(organisationId !== undefined ? { organisationId } : {}),
      domaines: DESTINATAIRE.test(p.expediteur) ? [domaineDe(p.expediteur)] : [],
      octets: p.message.length,
    });
    return { issue: 'REFUSE', motif };
  };
  const fermeture = await motifFermeture(pool, ctx);
  if (fermeture !== null) return refuse(fermeture);
  const dest = p.destinataire.toLowerCase();
  if (domaineDe(dest) !== ctx.config.domaineRelais) return refuse('ALIAS_INCONNU');
  const r = await pool.query<{ organisation_id: string; boite_interne: string }>(
    'SELECT organisation_id, boite_interne FROM pont_alias WHERE alias_local = $1',
    [dest.slice(0, dest.lastIndexOf('@'))],
  );
  const a = r.rows[0];
  if (a === undefined) return refuse('ALIAS_INCONNU');
  const org = await motifFermetureOrganisation(pool, ctx, a.organisation_id);
  if (org !== null) return refuse(org, a.organisation_id);
  if (p.message.length < 1 || p.message.length > TAILLE_MAX_OCTETS) return refuse('TAILLE', a.organisation_id);
  let copie: Buffer;
  try {
    copie = reecrireEntrant(p.message, dest, a.boite_interne);
  } catch (e) {
    if (e instanceof ErreurPont) return refuse(e.motif, a.organisation_id);
    throw e;
  }
  await livraison.livrer({ boiteInterne: a.boite_interne, message: copie });
  await journaliser(pool, {
    direction: 'ENTRANT',
    decision: 'LIVRE',
    organisationId: a.organisation_id,
    domaines: DESTINATAIRE.test(p.expediteur) ? [domaineDe(p.expediteur)] : [],
    nbDestinataires: 1,
    octets: copie.length,
  });
  return { issue: 'LIVRE', organisationId: a.organisation_id };
}

/**
 * Récepteur SMTP : ce destinataire peut-il recevoir ? Même chemin de code et mêmes requêtes que l'alias soit connu ou non
 * (aucune énumération par le temps de réponse) ; faux pour un alias inconnu, un autre domaine, une organisation fermée.
 */
export async function destinataireAccepte(pool: pg.Pool, ctx: ContextePont, destinataire: string): Promise<boolean> {
  const dest = destinataire.toLowerCase();
  const arobase = dest.lastIndexOf('@');
  const local = arobase > 0 ? dest.slice(0, arobase) : '';
  const r = await pool.query<{ organisation_id: string }>(
    'SELECT organisation_id FROM pont_alias WHERE alias_local = $1',
    [local],
  );
  const orgId = r.rows[0]?.organisation_id ?? null;
  const motifOrg = await pool.query<{ ferme: boolean }>(
    `SELECT NOT (EXISTS (SELECT 1 FROM pont_courriel_organisations WHERE organisation_id = $1::uuid AND actif)
                AND NOT EXISTS (SELECT 1 FROM pont_courriel_arrets
                                 WHERE region = $2 AND organisation_id = $1::uuid AND leve_le IS NULL)) AS ferme`,
    [orgId, ctx.region],
  );
  return (
    orgId !== null && motifOrg.rows[0]?.ferme === false && arobase > 0 && domaineDe(dest) === ctx.config.domaineRelais
  );
}

/** Décision du récepteur SMTP prise avant le routage (refus du réseau) : ENTRANT, sans corps ni adresse de destinataire. */
export async function journaliserRefusEntrant(
  q: Interrogeable,
  e: {
    readonly motif: MotifPont | MotifRecepteur;
    readonly expediteur?: string;
    readonly organisationId?: string;
    readonly octets?: number;
  },
): Promise<void> {
  await journaliser(q, {
    direction: 'ENTRANT',
    decision: 'REFUSE',
    motif: e.motif,
    ...(e.organisationId !== undefined ? { organisationId: e.organisationId } : {}),
    domaines: e.expediteur !== undefined && DESTINATAIRE.test(e.expediteur) ? [domaineDe(e.expediteur)] : [],
    octets: e.octets ?? 0,
  });
}

// ── Lectures ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface EtatPont {
  /** Vrai seulement si le pont peut servir dans la région (configuration, service actif, aucun arrêt global). */
  readonly ouvert: boolean;
  readonly motifFermeture: MotifPont | null;
  /** Noms (jamais les valeurs) des éléments de configuration absents ou mal formés. */
  readonly configurationManquante: readonly string[];
  readonly arrets: readonly ArretPont[];
  readonly organisationsActives: number;
  readonly file: Readonly<Record<string, number>>;
}

export async function lireEtat(pool: pg.Pool, ctx: ContextePont): Promise<EtatPont> {
  const motif = await motifFermeture(pool, ctx);
  const arrets = await pool.query<{ id: string; organisation_id: string | null; motif: string; decide_le: Date }>(
    'SELECT id, organisation_id, motif, decide_le FROM pont_courriel_arrets WHERE region = $1 AND leve_le IS NULL ORDER BY id',
    [ctx.region],
  );
  const orgs = await pool.query<{ n: string }>('SELECT count(*) AS n FROM pont_courriel_organisations WHERE actif');
  const file = await pool.query<{ etat: string; n: string }>(
    'SELECT etat, count(*) AS n FROM pont_sortants WHERE region = $1 GROUP BY etat',
    [ctx.region],
  );
  return {
    ouvert: motif === null,
    motifFermeture: motif,
    configurationManquante: elementsManquants(ctx.config),
    arrets: arrets.rows.map((a) => ({
      id: a.id,
      organisationId: a.organisation_id,
      motif: a.motif,
      decideLe: a.decide_le,
    })),
    organisationsActives: Number(orgs.rows[0]?.n ?? 0),
    file: Object.fromEntries(file.rows.map((l) => [l.etat, Number(l.n)])),
  };
}

export interface EntreeJournalPont {
  readonly id: string;
  readonly instant: Date;
  readonly direction: string;
  readonly decision: string;
  readonly motif: string | null;
  readonly organisationId: string | null;
  readonly aliasLocal: string | null;
  readonly messageId: string | null;
  readonly domaines: readonly string[];
  readonly nbDestinataires: number;
  readonly octets: number;
}

export async function listerJournalPont(
  q: Interrogeable,
  f: { organisationId?: string; decision?: string; avant?: string; limite: number },
): Promise<EntreeJournalPont[]> {
  const r = await q.query<{
    id: string;
    instant: Date;
    direction: string;
    decision: string;
    motif: string | null;
    organisation_id: string | null;
    alias_local: string | null;
    message_id: string | null;
    domaines: string[];
    nb_destinataires: number;
    octets: number;
  }>(
    `SELECT id, instant, direction, decision, motif, organisation_id, alias_local, message_id, domaines,
            nb_destinataires, octets
       FROM pont_courriel_journal
      WHERE ($1::uuid IS NULL OR organisation_id = $1) AND ($2::text IS NULL OR decision = $2)
        AND ($3::bigint IS NULL OR id < $3) ORDER BY id DESC LIMIT $4`,
    [f.organisationId ?? null, f.decision ?? null, f.avant ?? null, f.limite],
  );
  return r.rows.map((l) => ({
    id: l.id,
    instant: l.instant,
    direction: l.direction,
    decision: l.decision,
    motif: l.motif,
    organisationId: l.organisation_id,
    aliasLocal: l.alias_local,
    messageId: l.message_id,
    domaines: l.domaines,
    nbDestinataires: l.nb_destinataires,
    octets: l.octets,
  }));
}
