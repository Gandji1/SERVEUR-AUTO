import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { crc32 } from 'node:zlib';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

/**
 * Jetons des POSTES D'AMÉLIORATION (assistance par IA sous contrôle, docs/exploitation/maintenance-assistee-par-ia.md).
 *
 * Un poste lit l'état, le diagnostic, les journaux et les changements (`poste:lire`) et peut déposer une PROPOSITION de
 * changement en attente (`poste:proposer`) : rien d'autre. Un jeton de poste n'est jamais une identité humaine
 * (`oidc:`) : il ne peut ni approuver, ni refuser, ni déclencher, ni conclure un changement (ENG-10), et la base le refuse
 * aussi. Durée courte (7 jours au plus, 24 h par défaut), révocable, empreinte seule stockée, chaque usage journalisé.
 *
 * Format : « pst_ » + 72 chiffres hexadécimaux (64 aléatoires, 8 de CRC-32).
 */
export const PORTEES_POSTE = ['poste:lire', 'poste:proposer'] as const;
export type PorteePoste = (typeof PORTEES_POSTE)[number];
export const DUREE_POSTE_MAX_HEURES = 168;
export const DUREE_POSTE_DEFAUT_HEURES = 24;
/** Origine consignée de toute proposition : constante du schéma (CHECK de la table propositions_poste). */
export const ORIGINE_POSTE = 'poste_amelioration';

const FORMAT = /^pst_([0-9a-f]{64})([0-9a-f]{8})$/;
const crc = (a: string): string => crc32(a).toString(16).padStart(8, '0');

export function fabriquerJetonPoste(): string {
  const a = randomBytes(32).toString('hex');
  return `pst_${a}${crc(a)}`;
}

export function formeJetonPosteValide(jeton: string): boolean {
  const m = FORMAT.exec(jeton);
  if (!m?.[1] || !m[2]) return false;
  return timingSafeEqual(Buffer.from(m[2]), Buffer.from(crc(m[1])));
}

const empreinte = (jeton: string): Buffer => createHash('sha256').update(jeton, 'utf8').digest();

export interface PrincipalPoste {
  readonly id: string;
  readonly nom: string;
  readonly portees: ReadonlySet<PorteePoste>;
  /** Auteur consigné partout (journal d'audit, changement) : jamais « oidc: », donc jamais approbateur. */
  readonly auteur: string;
}

export interface VueJetonPoste {
  readonly id: string;
  readonly nom: string;
  readonly portees: readonly PorteePoste[];
  readonly creePar: string;
  readonly creeLe: Date;
  readonly expireLe: Date;
  readonly revoqueLe: Date | null;
  readonly dernierUsage: Date | null;
}

export interface NouveauJetonPoste {
  readonly nom: string;
  readonly portees: readonly string[];
  readonly dureeHeures?: number;
}

export async function creerJetonPoste(
  c: Client,
  x: Contexte,
  n: NouveauJetonPoste,
): Promise<{ jeton: string; vue: VueJetonPoste }> {
  const erreurs: { chemin: string; code: string; message?: string }[] = [];
  const nom = n.nom.trim();
  if (nom.length < 1 || nom.length > 100) erreurs.push({ chemin: 'nom', code: 'INVALID_LENGTH' });
  const portees = [...new Set(n.portees)];
  if (portees.length === 0) erreurs.push({ chemin: 'portees', code: 'EMPTY' });
  for (const p of portees)
    if (!(PORTEES_POSTE as readonly string[]).includes(p))
      erreurs.push({ chemin: 'portees', code: 'UNKNOWN_SCOPE', message: p.slice(0, 64) });
  const heures = n.dureeHeures ?? DUREE_POSTE_DEFAUT_HEURES;
  if (!Number.isInteger(heures) || heures < 1 || heures > DUREE_POSTE_MAX_HEURES)
    erreurs.push({
      chemin: 'dureeHeures',
      code: 'OUT_OF_RANGE',
      message: `entre 1 et ${String(DUREE_POSTE_MAX_HEURES)}`,
    });
  if (erreurs.length > 0) throw new ErreurMetier('VALIDATION_FAILED', 400, 'jeton de poste invalide', erreurs);
  const jeton = fabriquerJetonPoste();
  const r = await c.query<{ id: string; cree_le: Date; expire_le: Date }>(
    `INSERT INTO jetons_poste (nom, empreinte, portees, cree_par, expire_le)
     VALUES ($1, $2, $3, $4, now() + make_interval(hours => $5)) RETURNING id, cree_le, expire_le`,
    [nom, empreinte(jeton), portees, x.auteur, heures],
  );
  const l = r.rows[0];
  if (l === undefined) throw new Error('jeton de poste non créé');
  await auditer(c, {
    auteur: x.auteur,
    action: 'poste.jeton_cree',
    ressource: `jeton-poste/${l.id}`,
    apres: { nom, portees, expireLe: l.expire_le.toISOString() },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return {
    jeton,
    vue: {
      id: l.id,
      nom,
      portees: portees as PorteePoste[],
      creePar: x.auteur,
      creeLe: l.cree_le,
      expireLe: l.expire_le,
      revoqueLe: null,
      dernierUsage: null,
    },
  };
}

interface LigneJeton {
  id: string;
  nom: string;
  portees: PorteePoste[];
  cree_par: string;
  cree_le: Date;
  expire_le: Date;
  revoque_le: Date | null;
  dernier_usage: Date | null;
}
const enVue = (l: LigneJeton): VueJetonPoste => ({
  id: l.id,
  nom: l.nom,
  portees: l.portees,
  creePar: l.cree_par,
  creeLe: l.cree_le,
  expireLe: l.expire_le,
  revoqueLe: l.revoque_le,
  dernierUsage: l.dernier_usage,
});

export async function listerJetonsPoste(pool: pg.Pool | Client): Promise<VueJetonPoste[]> {
  const r = await pool.query<LigneJeton>(
    `SELECT id, nom, portees, cree_par, cree_le, expire_le, revoque_le, dernier_usage
       FROM jetons_poste ORDER BY id DESC LIMIT 200`,
  );
  return r.rows.map(enVue);
}

export async function revoquerJetonPoste(c: Client, x: Contexte, id: string): Promise<VueJetonPoste> {
  const r = await c.query<LigneJeton>(
    `SELECT id, nom, portees, cree_par, cree_le, expire_le, revoque_le, dernier_usage
       FROM jetons_poste WHERE id = $1 FOR UPDATE`,
    [id],
  );
  const l = r.rows[0];
  if (l === undefined) throw new ErreurMetier('POSTE_TOKEN_NOT_FOUND', 404, 'jeton de poste introuvable');
  if (l.revoque_le === null) {
    const u = await c.query<{ revoque_le: Date }>(
      'UPDATE jetons_poste SET revoque_le = now(), revoque_par = $2 WHERE id = $1 RETURNING revoque_le',
      [id, x.auteur],
    );
    l.revoque_le = u.rows[0]?.revoque_le ?? new Date();
    await auditer(c, {
      auteur: x.auteur,
      action: 'poste.jeton_revoque',
      ressource: `jeton-poste/${id}`,
      ...(x.adresse ? { adresse: x.adresse } : {}),
    });
  }
  return enVue(l);
}

const REFUS = (): ErreurMetier => new ErreurMetier('TOKEN_INVALID', 401, 'jeton absent, invalide, expiré ou révoqué');

/** Authentifie un jeton de poste ; tout échec est le même 401 (aucune indication sur la cause). */
export async function authentifierJetonPoste(pool: pg.Pool, brut: string, maintenant: Date): Promise<PrincipalPoste> {
  if (!formeJetonPosteValide(brut)) throw REFUS();
  const r = await pool.query<{ id: string; nom: string; portees: PorteePoste[] }>(
    `SELECT id, nom, portees FROM jetons_poste
      WHERE empreinte = $1 AND revoque_le IS NULL AND expire_le > $2`,
    [empreinte(brut), maintenant],
  );
  const l = r.rows[0];
  if (l === undefined) throw REFUS();
  await pool.query('UPDATE jetons_poste SET dernier_usage = $2 WHERE id = $1', [l.id, maintenant]);
  return { id: l.id, nom: l.nom, portees: new Set(l.portees), auteur: `poste:${l.id}` };
}

export function exigerPorteePoste(p: PrincipalPoste, portee: PorteePoste): void {
  if (!p.portees.has(portee)) throw new ErreurMetier('FORBIDDEN', 403, `portée requise : ${portee}`);
}
