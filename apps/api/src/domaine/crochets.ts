import { createHmac, randomInt } from 'node:crypto';
import { signerCrochet } from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { enregistrerEvenement, type EvenementPublie } from '../donnees/evenements.js';
import { envoyer, ErreurSortie, verifierCible, type PolitiqueSortie, type Resolveur } from '../http/sortie.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

/**
 * API-06 : crochets sortants signés, reprises bornées.
 *
 * Signature au format « Standard Webhooks » du contrat (contracts/src/evenements.ts, signerCrochet). webhook-id est l'identifiant de l'événement : stable d'une
 * tentative à l'autre, il permet au destinataire d'ignorer un doublon (remise au moins une fois, INV-07).
 *
 * Le secret de chaque crochet est dérivé de la clé maîtresse du déploiement (secret SOPS, ≥ 32 octets) et de
 * (identifiant, génération) : rien de secret n'est stocké en base (ADM-12) ; une rotation incrémente la
 * génération. Le secret est montré au client à la création et à chaque rotation.
 */
export const TENTATIVES_MAX = 8;
/** Attente après la tentative n (1 à 7) : ≈ 27,6 h au total, puis abandon. */
export const DELAIS_S = [5, 300, 1800, 7200, 18_000, 36_000, 36_000] as const;
/** Bail d'une tentative en cours : au-delà, une instance tombée est relayée. */
export const BAIL_S = 120;
/** Désactivation après ce nombre de remises consécutives abandonnées. */
export const ABANDONS_AVANT_DESACTIVATION = 10;

const TYPES = /^(\*|[a-z_]+\.\*|[a-z_]+\.[a-z_]+)$/;

export function deriverSecret(cleMaitresse: Buffer, crochetId: string, generation: number): Buffer {
  if (cleMaitresse.length < 32) throw new Error('clé maîtresse des crochets trop courte (32 octets au moins)');
  return createHmac('sha256', cleMaitresse)
    .update(`souverainnet/crochet/v1/${crochetId}/${String(generation)}`)
    .digest();
}

export const secretAffiche = (s: Buffer): string => `whsec_${s.toString('base64')}`;

export interface Crochet {
  readonly id: string;
  readonly organisationId: string;
  readonly url: string;
  readonly types: readonly string[];
  readonly etat: 'ACTIF' | 'DESACTIVE';
  readonly creeLe: Date;
}

export interface ConfigCrochets {
  readonly cleMaitresse: Buffer;
  /** Pool du journal des refus de sortie : transaction à part, qui survit à l'annulation de la requête. */
  readonly journal: pg.Pool;
  readonly politique: PolitiqueSortie;
  readonly resoudre?: Resolveur;
}

function controlerTypes(types: readonly string[]): string[] {
  const uniques = [...new Set(types)];
  const erreurs = uniques
    .filter((t) => !TYPES.test(t))
    .map((t) => ({ chemin: 'types', code: 'INVALID_EVENT_TYPE', message: t.slice(0, 64) }));
  if (uniques.length === 0 || uniques.length > 64)
    erreurs.push({ chemin: 'types', code: 'OUT_OF_RANGE', message: '1 à 64 types' });
  if (erreurs.length > 0) throw new ErreurMetier('VALIDATION_FAILED', 400, 'types d’événements invalides', erreurs);
  return uniques;
}

export const CROCHETS_MAX = 10;
/** Livraisons prises au plus par organisation et par lot (équité entre locataires, S2-4). */
export const PAR_ORGANISATION_ET_LOT = 3;
/** Envois simultanés au plus par instance. */
export const ENVOIS_SIMULTANES = 8;

declare const verifiee: unique symbol;
/** Destination vérifiée HORS transaction (aucune connexion à la base n'attend le DNS, S2-3). */
export interface DestinationVerifiee {
  readonly url: string;
  readonly [verifiee]: true;
}

/**
 * E-14 : la destination est vérifiée dès l'écriture — URL, résolution bornée, plages ; un refus est journalisé
 * dans l'audit avec son détail, mais le client ne reçoit qu'un motif générique : la création d'un crochet ne
 * sert pas d'oracle de résolution interne (S3-1). Elle est vérifiée de nouveau à chaque remise.
 */
export async function verifierDestination(
  cfg: ConfigCrochets,
  x: Contexte,
  organisationId: string,
  url: string,
): Promise<DestinationVerifiee> {
  if (url.length > 2048)
    throw new ErreurMetier('VALIDATION_FAILED', 400, 'URL trop longue', [{ chemin: 'url', code: 'TOO_LONG' }]);
  try {
    await verifierCible(url, cfg.politique, cfg.resoudre);
  } catch (e) {
    if (!(e instanceof ErreurSortie)) throw e;
    await journaliserRefus(cfg.journal, x, organisationId, url, e);
    throw new ErreurMetier(
      'WEBHOOK_DESTINATION_REFUSED',
      422,
      'destination refusée : https public requis, adresse interne, réservée ou non résolue',
    );
  }
  return { url } as DestinationVerifiee;
}

/** Origine seule (schéma, hôte, port) : le chemin d'une URL de crochet peut être une capacité (S3-4). */
export const origineDe = (url: string): string => new URL(url).origin;

export async function creerCrochet(
  c: Client,
  x: Contexte,
  cfg: ConfigCrochets,
  n: { organisationId: string; destination: DestinationVerifiee; types: readonly string[] },
): Promise<{ crochet: Crochet; secret: string }> {
  const types = controlerTypes(n.types);
  const url = n.destination.url;
  const nb = await c.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM crochets WHERE organisation_id = $1 AND supprime_le IS NULL',
    [n.organisationId],
  );
  if ((nb.rows[0]?.n ?? 0) >= CROCHETS_MAX)
    throw new ErreurMetier('WEBHOOK_QUOTA_EXCEEDED', 409, `au plus ${String(CROCHETS_MAX)} crochets par organisation`);
  const r = await c.query<{ id: string; cree_le: Date }>(
    'INSERT INTO crochets (organisation_id, url, types) VALUES ($1, $2, $3) RETURNING id, cree_le',
    [n.organisationId, url, types],
  );
  const l = r.rows[0];
  if (!l) throw new Error('crochet non créé');
  await enregistrerEvenement(c, {
    agregatType: 'crochet',
    agregatId: l.id,
    version: 1,
    type: 'crochet.cree',
    donnees: { origine: origineDe(url), types },
    correlation: x.correlation,
    organisationId: n.organisationId,
  });
  await auditer(c, {
    auteur: x.auteur,
    action: 'crochet.creer',
    ressource: `organisation/${n.organisationId}/crochet/${l.id}`,
    apres: { url, types },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return {
    crochet: { id: l.id, organisationId: n.organisationId, url, types, etat: 'ACTIF', creeLe: l.cree_le },
    secret: secretAffiche(deriverSecret(cfg.cleMaitresse, l.id, 1)),
  };
}

/** E-14 : tout refus de destination est journalisé dans l'audit (transaction à part). */
async function journaliserRefus(
  journal: pg.Pool,
  x: Contexte,
  organisationId: string,
  url: string,
  e: ErreurSortie,
): Promise<void> {
  await transaction(journal, (c) =>
    auditer(c, {
      auteur: x.auteur,
      action: 'crochet.sortie_refusee',
      ressource: `organisation/${organisationId}/crochet`,
      apres: { url: url.slice(0, 2048), code: e.code, motif: e.message },
      ...(x.adresse ? { adresse: x.adresse } : {}),
    }),
  );
}

export async function listerCrochets(c: Client | pg.Pool, organisationId: string): Promise<Crochet[]> {
  const r = await c.query<{ id: string; url: string; types: string[]; etat: 'ACTIF' | 'DESACTIVE'; cree_le: Date }>(
    'SELECT id, url, types, etat, cree_le FROM crochets WHERE organisation_id = $1 AND supprime_le IS NULL ORDER BY id',
    [organisationId],
  );
  return r.rows.map((l) => ({ id: l.id, organisationId, url: l.url, types: l.types, etat: l.etat, creeLe: l.cree_le }));
}

const correspond = (types: readonly string[], type: string): boolean =>
  types.some((t) => t === '*' || t === type || (t.endsWith('.*') && type.startsWith(t.slice(0, -1))));

/**
 * Appelé par le publieur pour chaque événement d'une organisation. Idempotent (contrainte d'unicité) : une
 * nouvelle remise du même événement ne crée pas de seconde livraison (INV-07).
 */
export async function planifierLivraisons(pool: pg.Pool, e: EvenementPublie): Promise<number> {
  if (e.organisationId === null) return 0;
  const crochets = await pool.query<{ id: string; types: string[] }>(
    "SELECT id, types FROM crochets WHERE organisation_id = $1 AND etat = 'ACTIF' AND supprime_le IS NULL",
    [e.organisationId],
  );
  // Un événement d'essai (POST /webhooks/{id}/actions/essayer) n'est remis qu'au crochet essayé.
  const cibles =
    e.type === 'crochet.essai'
      ? crochets.rows.filter((k) => k.id === e.agregat.id)
      : crochets.rows.filter((k) => correspond(k.types, e.type));
  let n = 0;
  for (const k of cibles) {
    const r = await pool.query(
      'INSERT INTO livraisons_crochet (crochet_id, evenement_id) VALUES ($1, $2) ON CONFLICT (crochet_id, evenement_id) DO NOTHING',
      [k.id, e.id],
    );
    n += r.rowCount ?? 0;
  }
  return n;
}

interface Prise {
  id: string;
  crochet_id: string;
  organisation_id: string;
  url: string;
  rotation: number;
  crochet_actif: boolean;
  tentatives: number;
  evenement_id: string;
  type: string;
  donnees: Record<string, unknown>;
  survenu_le: Date;
}

/**
 * API-06 : délai de reprise tiré dans [0,9 × s ; 1,1 × s], à la milliseconde. Arrondi à la seconde, la gigue
 * disparaissait pour les petits délais (5 s donnait toujours 5 s) et sortait de la borne au tirage extrême (6 s).
 */
export const jitter = (s: number): number => Math.round(s * (900 + randomInt(0, 201))) / 1000;

/**
 * Remet les livraisons dues. Prise sous bail (tentative comptée), envoi hors transaction, puis résultat :
 * 2xx livrée ; 5xx, 408, 429 et erreurs réseau reprises selon DELAIS_S jusqu'à TENTATIVES_MAX ; destination
 * refusée, redirection et autres 4xx abandonnées aussitôt (refus de sortie journalisé dans l'audit). Après
 * ABANDONS_AVANT_DESACTIVATION abandons consécutifs, le crochet est désactivé (événement et audit).
 */
export async function livrerCrochets(
  pool: pg.Pool,
  cfg: ConfigCrochets,
  lot = 20,
): Promise<{ livrees: number; reprises: number; abandonnees: number }> {
  const bilan = { livrees: 0, reprises: 0, abandonnees: 0 };
  if (Math.ceil(lot / ENVOIS_SIMULTANES) * cfg.politique.delaiMs * 2 > BAIL_S * 1000)
    throw new Error('lot trop grand pour le bail : une livraison pourrait être prise deux fois');
  // Tentatives épuisées dont le bail a expiré (panne pendant la dernière) : abandon.
  await pool.query(
    `UPDATE livraisons_crochet SET etat = 'ABANDONNEE', derniere_erreur = coalesce(derniere_erreur, 'LEASE_EXPIRED')
      WHERE etat = 'EN_ATTENTE' AND tentatives >= $1 AND prochaine_tentative <= now()`,
    [TENTATIVES_MAX],
  );
  const prises = await transaction(pool, async (c) => {
    const r = await c.query<Prise>(
      `WITH candidates AS (
         SELECT c.id FROM (
           SELECT l.id, l.prochaine_tentative,
                  row_number() OVER (PARTITION BY k.organisation_id ORDER BY l.prochaine_tentative) AS rang
             FROM livraisons_crochet l JOIN crochets k ON k.id = l.crochet_id
            WHERE l.etat = 'EN_ATTENTE' AND l.prochaine_tentative <= now() AND l.tentatives < $1) c
          -- Tourniquet : la première remise due de chaque organisation, puis la deuxième, etc.
          WHERE c.rang <= $4 ORDER BY c.rang, c.prochaine_tentative LIMIT $2),
       dues AS (
         SELECT l.id FROM livraisons_crochet l WHERE l.id IN (SELECT id FROM candidates)
           FOR UPDATE SKIP LOCKED)
       UPDATE livraisons_crochet l SET tentatives = l.tentatives + 1, prochaine_tentative = now() + make_interval(secs => $3)
         FROM dues, crochets k, evenements_sortants e
        WHERE l.id = dues.id AND k.id = l.crochet_id AND e.id = l.evenement_id
        RETURNING l.id, l.crochet_id, k.organisation_id, k.url, k.rotation,
                  (k.etat = 'ACTIF' AND k.supprime_le IS NULL) AS crochet_actif, l.tentatives,
                  e.id AS evenement_id, e.type, e.donnees, e.survenu_le`,
      [TENTATIVES_MAX, lot, BAIL_S, PAR_ORGANISATION_ET_LOT],
    );
    return r.rows;
  });
  // Envois concurrents bornés ; le bail couvre largement la durée d'un lot (aucune double prise, S2-4).
  const traiter = async (p: Prise): Promise<void> => {
    const issue = await tenter(p, cfg);
    if (issue.genre === 'livree') {
      await pool.query(
        "UPDATE livraisons_crochet SET etat = 'LIVREE', dernier_statut = $2, derniere_erreur = NULL WHERE id = $1",
        [p.id, issue.statut],
      );
      bilan.livrees++;
    } else if (issue.genre === 'reprise' && p.tentatives < TENTATIVES_MAX) {
      await pool.query(
        `UPDATE livraisons_crochet SET prochaine_tentative = now() + make_interval(secs => $2), dernier_statut = $3, derniere_erreur = $4 WHERE id = $1`,
        [p.id, jitter(DELAIS_S[p.tentatives - 1] ?? 36_000), issue.statut ?? null, issue.code],
      );
      bilan.reprises++;
    } else {
      await pool.query(
        "UPDATE livraisons_crochet SET etat = 'ABANDONNEE', dernier_statut = $2, derniere_erreur = $3 WHERE id = $1",
        [p.id, issue.statut ?? null, issue.genre === 'reprise' ? 'RETRIES_EXHAUSTED' : issue.code],
      );
      bilan.abandonnees++;
      if (issue.genre === 'abandon' && issue.sortieRefusee !== undefined)
        await journaliserRefus(
          cfg.journal,
          { auteur: 'systeme:crochets', correlation: p.evenement_id.replaceAll('-', '') },
          p.organisation_id,
          p.url,
          issue.sortieRefusee,
        );
      await desactiverSiNecessaire(pool, p);
    }
  };
  const file = [...prises];
  await Promise.all(
    Array.from({ length: Math.min(ENVOIS_SIMULTANES, file.length) }, async () => {
      for (let p = file.shift(); p !== undefined; p = file.shift()) await traiter(p);
    }),
  );
  return bilan;
}

type Issue =
  | { genre: 'livree'; statut: number }
  | { genre: 'reprise'; code: string; statut?: number }
  | { genre: 'abandon'; code: string; statut?: number; sortieRefusee?: ErreurSortie };

async function tenter(p: Prise, cfg: ConfigCrochets): Promise<Issue> {
  if (!p.crochet_actif) return { genre: 'abandon', code: 'WEBHOOK_DISABLED' };
  const corps = JSON.stringify({
    id: p.evenement_id,
    type: p.type,
    organisationId: p.organisation_id,
    survenuLe: p.survenu_le.toISOString(),
    donnees: p.donnees,
  });
  const secret = deriverSecret(cfg.cleMaitresse, p.crochet_id, p.rotation);
  try {
    const r = await envoyer(
      p.url,
      {
        'content-type': 'application/json',
        'user-agent': 'SouverainNet-Crochets/1',
        ...signerCrochet([secret], p.evenement_id, corps, Date.now()),
      },
      Buffer.from(corps),
      cfg.politique,
      cfg.resoudre,
    );
    if (r.statut >= 200 && r.statut < 300) return { genre: 'livree', statut: r.statut };
    if (r.statut >= 500 || r.statut === 408 || r.statut === 429)
      return { genre: 'reprise', code: 'HTTP_ERROR', statut: r.statut };
    return { genre: 'abandon', code: 'HTTP_REJECTED', statut: r.statut };
  } catch (e) {
    if (!(e instanceof ErreurSortie)) throw e;
    if (e.definitive)
      return {
        genre: 'abandon',
        code: e.code,
        ...(e.code === 'EGRESS_URL_REFUSED' ||
        e.code === 'EGRESS_ADDRESS_REFUSED' ||
        e.code === 'EGRESS_REDIRECT_REFUSED'
          ? { sortieRefusee: e }
          : {}),
      };
    return { genre: 'reprise', code: e.code };
  }
}

async function desactiverSiNecessaire(pool: pg.Pool, p: Prise): Promise<void> {
  await transaction(pool, async (c) => {
    const r = await c.query<{ abandons: number }>(
      `SELECT count(*) FILTER (WHERE etat = 'ABANDONNEE')::int AS abandons
         FROM (SELECT etat FROM livraisons_crochet WHERE crochet_id = $1 AND etat <> 'EN_ATTENTE' ORDER BY id DESC LIMIT $2) d`,
      [p.crochet_id, ABANDONS_AVANT_DESACTIVATION],
    );
    if ((r.rows[0]?.abandons ?? 0) < ABANDONS_AVANT_DESACTIVATION) return;
    const u = await c.query<{ version: string }>(
      "UPDATE crochets SET etat = 'DESACTIVE', version = version + 1 WHERE id = $1 AND etat = 'ACTIF' RETURNING version",
      [p.crochet_id],
    );
    const v = u.rows[0];
    if (!v) return;
    const x = { auteur: 'systeme:crochets', correlation: p.evenement_id.replaceAll('-', '') };
    await enregistrerEvenement(c, {
      agregatType: 'crochet',
      agregatId: p.crochet_id,
      version: Number(v.version),
      type: 'crochet.desactive',
      donnees: { motif: `${String(ABANDONS_AVANT_DESACTIVATION)} remises consécutives abandonnées` },
      correlation: x.correlation,
      organisationId: p.organisation_id,
    });
    await auditer(c, {
      auteur: x.auteur,
      action: 'crochet.desactiver',
      ressource: `organisation/${p.organisation_id}/crochet/${p.crochet_id}`,
      avant: { etat: 'ACTIF' },
      apres: { etat: 'DESACTIVE' },
    });
  });
}
