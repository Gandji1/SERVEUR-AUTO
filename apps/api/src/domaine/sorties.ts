import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

/**
 * T5-01, SVC-11, APP-12 — règles de sortie du proxy.
 *
 * Une application qui déclare un domaine extérieur dans son manifeste (spec.network.egress) l'atteint UNIQUEMENT par le
 * proxy de sortie de la région. La déclaration vaut DEMANDE ; un opérateur l'approuve (droit sortie.approuver) avec une
 * expiration et des quotas. Rien ne passe sans les trois : déclaration vivante dans le manifeste, approbation non
 * expirée, application en service. Un seul de ces trois éléments qui manque, et la règle sort de la configuration du
 * proxy au tour suivant (config-proxy-sortie.ts) — échec fermé.
 */

/**
 * Plage des ports d'écoute du proxy, un par application (reconnaissance par le port : la politique réseau de l'espace
 * de l'application n'ouvre que celui-là). VALEUR SANS SOURCE : décision du MOA (docs/suivi/coordination.md).
 */
export const PLAGE_PORTS_PROXY = { min: 3200, max: 3999 } as const;
/** VALEURS SANS SOURCE : quotas par règle à l'approbation, sauf valeur donnée par l'opérateur (décision du MOA). */
export const QUOTAS_SORTIE_DEFAUT = { requetesHeure: 600, octetsJour: 104_857_600 } as const;
/** VALEURS SANS SOURCE : expiration d'une approbation, par défaut et au plus (décision du MOA). */
export const APPROBATION_JOURS = { defaut: 90, max: 365 } as const;
/** États d'une application dont la sortie est servie : elle tourne (ou se met à jour) ; arrêtée, elle ne sort pas. */
export const ETATS_APPLICATION_SERVIE = ['EN_SERVICE', 'DEGRADEE', 'MISE_A_JOUR', 'RETOUR_ARRIERE'] as const;
/** États d'une application qui n'a plus à porter de règle : toute règle vivante est révoquée. */
const ETATS_APPLICATION_FERMEE = ['SUPPRESSION', 'RETENTION', 'SUPPRIMEE'] as const;

/** Derniers segments réservés (RFC 6761, 6762, 8375 et noms internes) : jamais une destination extérieure. */
const SUFFIXES_INTERNES = new Set(['internal', 'local', 'localhost', 'lan', 'arpa', 'invalid', 'svc']);
const NOM_HOTE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Nom d'hôte exact et minuscule, ou undefined : adresse littérale, joker, nom interne ou forme invalide. */
export function normaliserHote(brut: unknown): string | undefined {
  if (typeof brut !== 'string' || brut.length === 0 || brut.length > 254) return undefined;
  const h = brut.endsWith('.') ? brut.slice(0, -1).toLowerCase() : brut.toLowerCase();
  if (h.length > 253 || !NOM_HOTE.test(h) || /^[0-9.]+$/.test(h)) return undefined;
  if (SUFFIXES_INTERNES.has(h.slice(h.lastIndexOf('.') + 1))) return undefined;
  return h;
}

export interface Destination {
  readonly hote: string;
  readonly port: number;
  readonly motif: string;
}

/** Destinations déclarées par un manifeste (spec.network.egress) ; une entrée invalide est ignorée (échec fermé). */
export function destinationsDeclarees(egress: unknown): Destination[] {
  if (!Array.isArray(egress)) return [];
  const vues = new Set<string>();
  const sortie: Destination[] = [];
  for (const e of egress as unknown[]) {
    if (typeof e !== 'object' || e === null) continue;
    const { host, port, reason } = e as Record<string, unknown>;
    const hote = normaliserHote(host);
    if (hote === undefined || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (typeof reason !== 'string' || reason.length < 10 || reason.length > 500) continue;
    if (vues.has(`${hote}:${String(port)}`)) continue;
    vues.add(`${hote}:${String(port)}`);
    sortie.push({ hote, port, motif: reason });
  }
  return sortie;
}

export type EtatRegle = 'DEMANDEE' | 'APPROUVEE' | 'REFUSEE' | 'REVOQUEE';

export interface RegleSortie {
  readonly id: string;
  readonly applicationId: string;
  readonly hote: string;
  readonly port: number;
  readonly motif: string;
  readonly etat: EtatRegle;
  readonly demandeLe: Date;
  readonly decidePar: string | null;
  readonly decideLe: Date | null;
  readonly motifDecision: string | null;
  readonly expireLe: Date | null;
  readonly quotaRequetesHeure: number;
  readonly quotaOctetsJour: number;
  readonly portProxy: number | null;
}

interface LigneRegle {
  id: string;
  application_id: string;
  hote: string;
  port: number;
  motif: string;
  etat: EtatRegle;
  demande_le: Date;
  decide_par: string | null;
  decide_le: Date | null;
  motif_decision: string | null;
  expire_le: Date | null;
  quota_requetes_heure: number;
  quota_octets_jour: string;
  port_proxy: number | null;
}

const enRegle = (l: LigneRegle): RegleSortie => ({
  id: l.id,
  applicationId: l.application_id,
  hote: l.hote,
  port: l.port,
  motif: l.motif,
  etat: l.etat,
  demandeLe: l.demande_le,
  decidePar: l.decide_par,
  decideLe: l.decide_le,
  motifDecision: l.motif_decision,
  expireLe: l.expire_le,
  quotaRequetesHeure: l.quota_requetes_heure,
  quotaOctetsJour: Number(l.quota_octets_jour),
  portProxy: l.port_proxy,
});

const COLONNES_REGLE = `r.id, r.application_id, r.hote, r.port, r.motif, r.etat, r.demande_le, r.decide_par, r.decide_le,
  r.motif_decision, r.expire_le, r.quota_requetes_heure, r.quota_octets_jour, p.port AS port_proxy`;
const JOINTURE_REGLE = 'FROM regles_sortie r LEFT JOIN ports_proxy_sortie p ON p.application_id = r.application_id';

/** Un texte libre refusé par le contrôle de secret de la base (ADM-12) est une erreur de saisie, pas une panne. */
function erreurSaisie(e: unknown): unknown {
  const { code, constraint } = e as { code?: string; constraint?: string };
  if (code === '23514' && constraint?.endsWith('_sans_secret') === true)
    return new ErreurMetier('VALIDATION_FAILED', 400, 'ADM-12 : le texte saisi ressemble à un secret');
  return e;
}

/**
 * Aligne les règles sur les manifestes (ADM-13 : le registre suit l'état désiré, jamais l'inverse) :
 *  - une destination déclarée sans règle vivante devient une règle DEMANDEE (idempotent) ;
 *  - une règle DEMANDEE ou APPROUVEE dont la déclaration a disparu du manifeste, ou dont l'application est supprimée,
 *    est RÉVOQUÉE : retirer la déclaration retire l'autorisation, sans attendre un opérateur.
 */
export async function synchroniserDemandes(
  c: Client,
  x: Contexte,
): Promise<{ readonly creees: number; readonly revoquees: number }> {
  const apps = await c.query<{ id: string; etat: string; sorties: unknown }>(
    `SELECT a.id, a.etat, a.manifeste #> '{spec,network,egress}' AS sorties FROM applications a
      WHERE jsonb_typeof(a.manifeste #> '{spec,network,egress}') = 'array'
         OR a.id IN (SELECT application_id FROM regles_sortie WHERE etat IN ('DEMANDEE', 'APPROUVEE'))
      ORDER BY a.id`,
  );
  let creees = 0;
  let revoquees = 0;
  for (const a of apps.rows) {
    const fermee = (ETATS_APPLICATION_FERMEE as readonly string[]).includes(a.etat);
    const declarees = fermee ? [] : destinationsDeclarees(a.sorties);
    for (const d of declarees) {
      const r = await c.query<{ id: string }>(
        `INSERT INTO regles_sortie (application_id, hote, port, motif, quota_requetes_heure, quota_octets_jour)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (application_id, hote, port) WHERE etat IN ('DEMANDEE', 'APPROUVEE') DO NOTHING RETURNING id`,
        [a.id, d.hote, d.port, d.motif, QUOTAS_SORTIE_DEFAUT.requetesHeure, QUOTAS_SORTIE_DEFAUT.octetsJour],
      );
      const id = r.rows[0]?.id;
      if (id === undefined) continue;
      creees++;
      await auditer(c, {
        auteur: x.auteur,
        action: 'sortie.demandee',
        ressource: `application/${a.id}/sortie/${id}`,
        apres: { hote: d.hote, port: d.port },
      });
    }
    const gardees = declarees.map((d) => `${d.hote}:${String(d.port)}`);
    const vivantes = await c.query<{ id: string; hote: string; port: number }>(
      `SELECT id, hote, port FROM regles_sortie WHERE application_id = $1 AND etat IN ('DEMANDEE', 'APPROUVEE') FOR UPDATE`,
      [a.id],
    );
    for (const v of vivantes.rows) {
      if (gardees.includes(`${v.hote}:${String(v.port)}`)) continue;
      await c.query(
        `UPDATE regles_sortie SET etat = 'REVOQUEE', decide_par = $2, decide_le = now(), maj_le = now(),
                motif_decision = $3 WHERE id = $1`,
        [v.id, x.auteur, fermee ? 'application fermée' : 'déclaration retirée du manifeste'],
      );
      revoquees++;
      await auditer(c, {
        auteur: x.auteur,
        action: 'sortie.revoquee',
        ressource: `application/${a.id}/sortie/${v.id}`,
        apres: { hote: v.hote, port: v.port, cause: fermee ? 'application fermée' : 'déclaration retirée' },
      });
    }
  }
  return { creees, revoquees };
}

/** Port du proxy de l'application : alloué une fois, jamais réattribué (une autre application ne l'hérite pas). */
async function portProxyDe(c: Client, applicationId: string): Promise<number> {
  // Une seule allocation à la fois : deux approbations simultanées ne choisissent jamais le même port.
  await c.query('SELECT pg_advisory_xact_lock(7260085)');
  const deja = await c.query<{ port: number }>('SELECT port FROM ports_proxy_sortie WHERE application_id = $1', [
    applicationId,
  ]);
  if (deja.rows[0] !== undefined) return deja.rows[0].port;
  const libre = await c.query<{ port: number }>(
    `SELECT g AS port FROM generate_series($1::int, $2::int) g
      WHERE NOT EXISTS (SELECT 1 FROM ports_proxy_sortie WHERE port = g) ORDER BY g LIMIT 1`,
    [PLAGE_PORTS_PROXY.min, PLAGE_PORTS_PROXY.max],
  );
  const port = libre.rows[0]?.port;
  if (port === undefined)
    throw new ErreurMetier('EGRESS_PORTS_EXHAUSTED', 409, 'SVC-11 : plus de port libre dans la plage du proxy');
  await c.query('INSERT INTO ports_proxy_sortie (application_id, port) VALUES ($1, $2)', [applicationId, port]);
  return port;
}

export type ActionRegle = 'approuver' | 'refuser' | 'revoquer';
export const ACTIONS_REGLE: readonly ActionRegle[] = ['approuver', 'refuser', 'revoquer'];

export interface ParametresDecision {
  readonly motif?: string;
  readonly dureeJours?: number;
  readonly quotaRequetesHeure?: number;
  readonly quotaOctetsJour?: number;
}

async function lireRegle(q: Pick<pg.Pool, 'query'>, id: string, verrou = false): Promise<LigneRegle | undefined> {
  const r = await q.query<LigneRegle>(
    `SELECT ${COLONNES_REGLE} ${JOINTURE_REGLE} WHERE r.id = $1 ${verrou ? 'FOR UPDATE OF r' : ''}`,
    [id],
  );
  return r.rows[0];
}

/**
 * Décision d'un opérateur (SVC-11 : « La demande est approuvée par un opérateur »). Approuver exige que la destination
 * soit TOUJOURS déclarée dans le manifeste de l'application, et que celle-ci soit en service.
 */
export async function deciderRegle(
  c: Client,
  x: Contexte,
  regleId: string,
  action: ActionRegle,
  p: ParametresDecision = {},
): Promise<RegleSortie> {
  const l = await lireRegle(c, regleId, true);
  if (l === undefined) throw new ErreurMetier('EGRESS_RULE_NOT_FOUND', 404, 'règle de sortie introuvable');
  const permis: Record<ActionRegle, readonly EtatRegle[]> = {
    approuver: ['DEMANDEE'],
    refuser: ['DEMANDEE'],
    revoquer: ['DEMANDEE', 'APPROUVEE'],
  };
  if (!permis[action].includes(l.etat))
    throw new ErreurMetier('EGRESS_RULE_STATE', 409, `règle ${l.etat} : « ${action} » impossible`);
  if (action !== 'approuver' && p.motif === undefined && action === 'refuser')
    throw new ErreurMetier('VALIDATION_FAILED', 400, 'un refus porte son motif');
  let vers: EtatRegle;
  let port: number | null = l.port_proxy;
  if (action === 'approuver') {
    const app = await c.query<{ etat: string; sorties: unknown }>(
      "SELECT etat, manifeste #> '{spec,network,egress}' AS sorties FROM applications WHERE id = $1 FOR SHARE",
      [l.application_id],
    );
    const a = app.rows[0];
    if (a === undefined || !(ETATS_APPLICATION_SERVIE as readonly string[]).includes(a.etat))
      throw new ErreurMetier('EGRESS_APPLICATION_NOT_SERVED', 409, 'SVC-11 : l’application n’est pas en service');
    if (!destinationsDeclarees(a.sorties).some((d) => d.hote === l.hote && d.port === l.port))
      throw new ErreurMetier(
        'EGRESS_NOT_DECLARED',
        422,
        'SVC-11 : la destination n’est plus déclarée dans le manifeste de l’application',
      );
    const jours = p.dureeJours ?? APPROBATION_JOURS.defaut;
    if (!Number.isInteger(jours) || jours < 1 || jours > APPROBATION_JOURS.max)
      throw new ErreurMetier(
        'VALIDATION_FAILED',
        400,
        `durée d'approbation : 1 à ${String(APPROBATION_JOURS.max)} jours`,
      );
    port = await portProxyDe(c, l.application_id);
    vers = 'APPROUVEE';
    await c
      .query(
        `UPDATE regles_sortie SET etat = 'APPROUVEE', decide_par = $2, decide_le = now(), maj_le = now(),
                expire_le = now() + make_interval(days => $3), motif_decision = $4,
                quota_requetes_heure = $5, quota_octets_jour = $6 WHERE id = $1`,
        [
          regleId,
          x.auteur,
          jours,
          p.motif ?? null,
          p.quotaRequetesHeure ?? l.quota_requetes_heure,
          p.quotaOctetsJour ?? Number(l.quota_octets_jour),
        ],
      )
      .catch((e: unknown) => {
        throw erreurSaisie(e);
      });
  } else {
    vers = action === 'refuser' ? 'REFUSEE' : 'REVOQUEE';
    await c
      .query(
        `UPDATE regles_sortie SET etat = $2, decide_par = $3, decide_le = now(), maj_le = now(), motif_decision = $4
          WHERE id = $1`,
        [regleId, vers, x.auteur, p.motif ?? null],
      )
      .catch((e: unknown) => {
        throw erreurSaisie(e);
      });
  }
  await auditer(c, {
    auteur: x.auteur,
    action: `sortie.${action}`,
    ressource: `application/${l.application_id}/sortie/${regleId}`,
    avant: { etat: l.etat },
    apres: { etat: vers, hote: l.hote, port: l.port, ...(port !== null ? { portProxy: port } : {}) },
    ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
  });
  const apres = await lireRegle(c, regleId);
  if (apres === undefined) throw new Error('règle disparue');
  return enRegle(apres);
}

export interface FiltreRegles {
  readonly etat?: EtatRegle;
  readonly applicationId?: string;
  readonly apres?: string;
  readonly limite: number;
}

export async function listerRegles(pool: pg.Pool, f: FiltreRegles): Promise<RegleSortie[]> {
  const r = await pool.query<LigneRegle>(
    `SELECT ${COLONNES_REGLE} ${JOINTURE_REGLE}
      WHERE ($1::text IS NULL OR r.etat = $1) AND ($2::uuid IS NULL OR r.application_id = $2)
        AND ($3::uuid IS NULL OR r.id > $3) ORDER BY r.id LIMIT $4`,
    [f.etat ?? null, f.applicationId ?? null, f.apres ?? null, f.limite],
  );
  return r.rows.map(enRegle);
}

export async function lireRegleSortie(pool: pg.Pool, id: string): Promise<RegleSortie> {
  const l = await lireRegle(pool, id);
  if (l === undefined) throw new ErreurMetier('EGRESS_RULE_NOT_FOUND', 404, 'règle de sortie introuvable');
  return enRegle(l);
}

// ── Règles effectives : ce que le proxy doit laisser passer, maintenant ─────────────────────────────────

export interface RegleEffective {
  readonly regleId: string;
  readonly applicationId: string;
  readonly identifiant: string;
  readonly portProxy: number;
  readonly hote: string;
  readonly port: number;
  readonly requetesHeure: number;
  readonly octetsJour: number;
  readonly quotaRequetesHeure: number;
  readonly quotaOctetsJour: number;
}

/**
 * Règles qui doivent être servies à l'instant donné, séparées de celles dont le quota est épuisé (requêtes de l'heure
 * écoulée, octets des 24 dernières heures, comptés dans le journal : une seule source de vérité, INV-05).
 * Une règle n'est servie que si elle est approuvée, non expirée, TOUJOURS déclarée au manifeste, et si l'application
 * est en service.
 */
export async function reglesEffectives(
  pool: pg.Pool,
  maintenant: Date,
): Promise<{ readonly actives: RegleEffective[]; readonly epuisees: RegleEffective[] }> {
  const r = await pool.query<{
    regle_id: string;
    application_id: string;
    identifiant: string;
    port_proxy: number;
    hote: string;
    port: number;
    requetes: string;
    octets: string;
    quota_requetes_heure: number;
    quota_octets_jour: string;
  }>(
    `SELECT r.id AS regle_id, r.application_id, a.identifiant_technique AS identifiant, p.port AS port_proxy,
            r.hote, r.port, r.quota_requetes_heure, r.quota_octets_jour,
            (SELECT count(*) FROM journal_sortie j WHERE j.application_id = r.application_id AND j.hote = r.hote
                AND j.port = r.port AND j.decision = 'AUTORISEE'
                AND j.instant > $1::timestamptz - interval '1 hour' AND j.instant <= $1::timestamptz) AS requetes,
            (SELECT coalesce(sum(j.octets_envoyes + j.octets_recus), 0) FROM journal_sortie j
              WHERE j.application_id = r.application_id AND j.hote = r.hote AND j.port = r.port
                AND j.decision = 'AUTORISEE'
                AND j.instant > $1::timestamptz - interval '1 day' AND j.instant <= $1::timestamptz) AS octets
       FROM regles_sortie r
       JOIN applications a ON a.id = r.application_id
       JOIN ports_proxy_sortie p ON p.application_id = r.application_id
      WHERE r.etat = 'APPROUVEE' AND r.expire_le > $1::timestamptz AND a.etat = ANY ($2::text[])
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(
                 CASE WHEN jsonb_typeof(a.manifeste #> '{spec,network,egress}') = 'array'
                      THEN a.manifeste #> '{spec,network,egress}' ELSE '[]'::jsonb END) e
           WHERE lower(rtrim(e ->> 'host', '.')) = r.hote
             AND CASE WHEN jsonb_typeof(e -> 'port') = 'number' THEN (e ->> 'port')::numeric END = r.port)
      ORDER BY p.port, r.hote, r.port`,
    [maintenant, [...ETATS_APPLICATION_SERVIE]],
  );
  const actives: RegleEffective[] = [];
  const epuisees: RegleEffective[] = [];
  for (const l of r.rows) {
    const e: RegleEffective = {
      regleId: l.regle_id,
      applicationId: l.application_id,
      identifiant: l.identifiant,
      portProxy: l.port_proxy,
      hote: l.hote,
      port: l.port,
      requetesHeure: Number(l.requetes),
      octetsJour: Number(l.octets),
      quotaRequetesHeure: l.quota_requetes_heure,
      quotaOctetsJour: Number(l.quota_octets_jour),
    };
    (e.requetesHeure >= e.quotaRequetesHeure || e.octetsJour >= e.quotaOctetsJour ? epuisees : actives).push(e);
  }
  return { actives, epuisees };
}

// ── Journal ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface EntreeJournalSortie {
  readonly id: string;
  readonly instant: Date;
  readonly applicationId: string | null;
  readonly hote: string;
  readonly port: number | null;
  readonly methode: string;
  readonly decision: 'AUTORISEE' | 'REFUSEE';
  readonly motif: string | null;
  readonly octetsEnvoyes: number;
  readonly octetsRecus: number;
  readonly region: string;
}

export interface FiltreJournal {
  readonly applicationId?: string;
  readonly decision?: 'AUTORISEE' | 'REFUSEE';
  /** Curseur : identifiant de la dernière entrée vue ; l'ordre est du plus récent au plus ancien. */
  readonly avant?: string;
  readonly limite: number;
}

export async function listerJournalSortie(pool: pg.Pool, f: FiltreJournal): Promise<EntreeJournalSortie[]> {
  const r = await pool.query<{
    id: string;
    instant: Date;
    application_id: string | null;
    hote: string;
    port: number | null;
    methode: string;
    decision: 'AUTORISEE' | 'REFUSEE';
    motif: string | null;
    octets_envoyes: string;
    octets_recus: string;
    region: string;
  }>(
    `SELECT id, instant, application_id, hote, port, methode, decision, motif, octets_envoyes, octets_recus, region
       FROM journal_sortie
      WHERE ($1::uuid IS NULL OR application_id = $1) AND ($2::text IS NULL OR decision = $2)
        AND ($3::bigint IS NULL OR id < $3) ORDER BY id DESC LIMIT $4`,
    [f.applicationId ?? null, f.decision ?? null, f.avant ?? null, f.limite],
  );
  return r.rows.map((l) => ({
    id: l.id,
    instant: l.instant,
    applicationId: l.application_id,
    hote: l.hote,
    port: l.port,
    methode: l.methode,
    decision: l.decision,
    motif: l.motif,
    octetsEnvoyes: Number(l.octets_envoyes),
    octetsRecus: Number(l.octets_recus),
    region: l.region,
  }));
}
