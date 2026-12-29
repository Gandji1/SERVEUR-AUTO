import { randomBytes } from 'node:crypto';
import { ErreurMetier } from '../domaine/erreurs.js';
import { ErreurIdempotence } from '../donnees/idempotence.js';
import { PublicationOccupee } from '../domaine/file-par-cle.js';

/** API-02 : identifiant de corrélation — 32 chiffres hexadécimaux (format W3C trace-id). */
const CORRELATION = /^[0-9a-f]{32}$/;
const NUL = '0'.repeat(32);

/**
 * Reprend l'identifiant fourni par l'appelant (en-tête X-Correlation-Id, ou trace-id de traceparent) s'il est
 * bien formé ; sinon en crée un. Une valeur mal formée n'est jamais recopiée (injection dans les journaux).
 */
export function correlationDe(entetes: Readonly<Record<string, string | string[] | undefined>>): string {
  const brut = entetes['x-correlation-id'];
  const fourni = typeof brut === 'string' ? brut.toLowerCase() : undefined;
  if (fourni !== undefined && CORRELATION.test(fourni) && fourni !== NUL) return fourni;
  const tp = entetes['traceparent'];
  const trace = typeof tp === 'string' ? /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(tp)?.[1] : undefined;
  if (trace !== undefined && trace !== NUL) return trace;
  return randomBytes(16).toString('hex');
}

export interface Probleme {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly code: string;
  readonly detail?: string;
  readonly instance?: string;
  readonly traceId: string;
  readonly erreurs?: readonly { chemin: string; code: string; message?: string }[];
}

/** Titres stables par code (anglais technique côté contrat, comme les codes ; le détail reste lisible). */
const TITRES: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  410: 'Gone',
  413: 'Content Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Content',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

const DETAIL_IDEMPOTENCE: Readonly<Record<ErreurIdempotence['code'], string>> = {
  IDEMPOTENCY_KEY_REUSED: 'cette clé a déjà servi pour une requête au corps différent',
  IDEMPOTENCY_IN_PROGRESS: 'une requête avec cette clé est en cours',
  IDEMPOTENCY_KEY_INVALID: 'clé d’idempotence mal formée',
  IDEMPOTENCY_RESERVATION_LOST: 'la réservation de cette clé a expiré pendant l’opération ; rejouez la requête',
};

/** Type RFC 9457 : URN stable dérivée du code (aucune dépendance à un site de documentation). */
export const typeDe = (code: string): string => `urn:souverainnet:probleme:${code.toLowerCase().replaceAll('_', '-')}`;

/**
 * API-02 : traduit toute erreur en Problem Details (RFC 9457). Une erreur inattendue devient 500 INTERNAL sans
 * message, trace ni nom de contrainte (aucune fuite de schéma ou de secret) ; elle est journalisée à part.
 */
const CODES_HTTP: Readonly<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  406: 'NOT_ACCEPTABLE',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
};

/**
 * Ramène les erreurs connues du cadre (Fastify, NestJS) et de la base à une erreur métier stable. Un secret
 * refusé par la base (ADM-12, contrainte *_sans_secret) est une erreur de l'appelant : 422 SECRET_REFUSED.
 */
export function normaliser(e: unknown): unknown {
  if (e instanceof ErreurMetier || e instanceof ErreurIdempotence) return e;
  // DAT-12 : la publication précédente de la même clé dépasse l'attente ; la réservation est confirmée, rejouer suffit.
  if (e instanceof PublicationOccupee)
    return new ErreurMetier('PUBLICATION_BUSY', 503, 'publication de la même clé en cours : rejouez la promotion');
  const o = (e ?? {}) as {
    code?: unknown;
    constraint?: unknown;
    statusCode?: unknown;
    status?: unknown;
    getStatus?: unknown;
  };
  if (o.code === '23514' && typeof o.constraint === 'string' && o.constraint.includes('sans_secret'))
    return new ErreurMetier('SECRET_REFUSED', 422, 'une valeur a la forme d’un secret : elle est refusée (ADM-12)');
  // CLU-03 : hors de la région d'écriture du registre (région isolée, copie en lecture), la base refuse toute écriture du
  // registre (SQLSTATE 25006, migration 0012). C'est un refus attendu, pas une panne : 503 stable, lectures inchangées.
  if (o.code === '25006')
    return new ErreurMetier(
      'REGISTRY_READ_ONLY',
      503,
      'créations et modifications de noms refusées : le registre n’est pas joignable en écriture depuis cette région (CLU-03)',
    );
  // Conflit de sérialisation ou interblocage persistant après les reprises : la requête peut être rejouée.
  if (o.code === '40001' || o.code === '40P01')
    return new ErreurMetier('CONFLICT_RETRY', 503, 'conflit d’écriture concurrente : rejouez la requête');
  if (o.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' || (e instanceof SyntaxError && o.statusCode === 400))
    return new ErreurMetier('MALFORMED_JSON', 400, 'corps JSON vide ou mal formé');
  const statut =
    typeof o.getStatus === 'function'
      ? Number((o.getStatus as () => unknown).call(e))
      : typeof o.statusCode === 'number'
        ? o.statusCode
        : undefined;
  if (statut !== undefined && statut >= 400 && statut < 500) {
    const code = CODES_HTTP[statut] ?? 'BAD_REQUEST';
    return new ErreurMetier(
      code,
      statut,
      code === 'NOT_FOUND' ? 'ressource ou route inconnue' : code.toLowerCase().replaceAll('_', ' '),
    );
  }
  return e;
}

export function enProbleme(brute: unknown, traceId: string, instance?: string): Probleme {
  const e = normaliser(brute);
  let code = 'INTERNAL';
  let status = 500;
  let detail: string | undefined;
  let erreurs: Probleme['erreurs'];
  if (e instanceof ErreurMetier) {
    ({ code, statut: status } = e);
    detail = e.message;
    erreurs = e.erreurs;
  } else if (e instanceof ErreurIdempotence) {
    ({ code, statut: status } = e);
    detail = DETAIL_IDEMPOTENCE[e.code];
  }
  return {
    type: typeDe(code),
    title: TITRES[status] ?? (status < 500 ? 'Client Error' : 'Server Error'),
    status,
    code,
    ...(detail !== undefined ? { detail } : {}),
    ...(instance !== undefined ? { instance } : {}),
    traceId,
    ...(erreurs !== undefined && erreurs.length > 0 ? { erreurs } : {}),
  };
}

export const TYPE_PROBLEME = 'application/problem+json';
