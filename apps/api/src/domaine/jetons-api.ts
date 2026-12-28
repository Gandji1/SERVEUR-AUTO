import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { autoriser, type Attribution, type Role } from '@souverainnet/contracts';
import { crc32 } from 'node:zlib';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

/**
 * API-05 : portées des jetons d'API. Liste fermée, publiée dans le contrat (contracts/openapi.yaml, schéma
 * Portee) ; un test vérifie que les deux listes sont identiques (une seule source de vérité, INV-05).
 */
export const PORTEES = [
  'organisations:lire',
  'organisations:ecrire',
  'domaines:lire',
  'domaines:ecrire',
  'applications:lire',
  'applications:ecrire',
  'taches:lire',
  'evenements:lire',
  'crochets:gerer',
  'jetons:gerer',
  'consommation:lire',
  'sauvegardes:restaurer',
  'sauvegardes:telecharger',
] as const;
export type Portee = (typeof PORTEES)[number];

export const DUREE_MAX_JOURS = 366;
/** Jetons actifs au plus par organisation (borne l'amplification de la limite de débit, S3-3). */
export const JETONS_ACTIFS_MAX = 100;

/**
 * ADM-01 et E-32 : chaque portée correspond à une action de la table des droits. Un jeton ne vaut jamais plus
 * que le rôle ACTUEL de son créateur dans l'organisation : une portée que ce rôle n'accorde pas sans condition
 * est refusée à la création et ignorée à l'usage (le rôle peut avoir changé entre-temps).
 */
export const ACTION_DE_PORTEE: Readonly<Record<Portee, string>> = {
  'organisations:lire': 'organisation.lire',
  'organisations:ecrire': 'membre.gerer',
  'domaines:lire': 'domaine.lire',
  'domaines:ecrire': 'domaine.gerer',
  'applications:lire': 'application.lire',
  'applications:ecrire': 'application.deployer',
  'taches:lire': 'tache.lire',
  'evenements:lire': 'evenement.suivre',
  'crochets:gerer': 'crochet.gerer',
  'jetons:gerer': 'jeton_api.gerer',
  'consommation:lire': 'facturation.lire',
  'sauvegardes:restaurer': 'sauvegarde.restaurer',
  'sauvegardes:telecharger': 'sauvegarde.telecharger',
};

export function porteesDuRole(attributions: readonly Attribution[], organisationId: string): Set<Portee> {
  return new Set(
    PORTEES.filter((p) => {
      const d = autoriser(attributions, ACTION_DE_PORTEE[p], { organisationId });
      return d.permis && d.conditions.length === 0;
    }),
  );
}

async function attributionsDe(
  c: Client | pg.Pool,
  utilisateurId: string,
  organisationId: string,
): Promise<Attribution[]> {
  const r = await c.query<{ role: Role }>(
    'SELECT role FROM appartenances WHERE utilisateur_id = $1 AND organisation_id = $2 AND supprime_le IS NULL',
    [utilisateurId, organisationId],
  );
  return r.rows.map((l) => ({ role: l.role, organisationId }));
}

/**
 * Format : « snk_ » + 64 chiffres hexadécimaux aléatoires (256 bits) + 8 de CRC-32. Le préfixe et la somme de
 * contrôle permettent la détection par les analyseurs de secrets (gitleaks, .gitleaks.toml) et le rejet d'une
 * faute de frappe sans requête à la base.
 */
const FORMAT = /^snk_([0-9a-f]{64})([0-9a-f]{8})$/;
const crc = (aleatoire: string): string => crc32(aleatoire).toString(16).padStart(8, '0');

export function fabriquerJeton(): string {
  const aleatoire = randomBytes(32).toString('hex');
  return `snk_${aleatoire}${crc(aleatoire)}`;
}

export function formeValide(jeton: string): boolean {
  const m = FORMAT.exec(jeton);
  if (!m?.[1] || !m[2]) return false;
  const a = Buffer.from(m[2]);
  const b = Buffer.from(crc(m[1]));
  return timingSafeEqual(a, b);
}

const empreinte = (jeton: string): Buffer => createHash('sha256').update(jeton, 'utf8').digest();

export interface NouveauJeton {
  readonly organisationId: string;
  readonly creePar: string;
  readonly nom: string;
  readonly portees: readonly string[];
  readonly dureeJours: number;
  /** Jeton qui crée celui-ci : les portées demandées doivent être les siennes, l'échéance ne le dépasse pas. */
  readonly parent?: { readonly id: string; readonly portees: ReadonlySet<Portee> };
}

export interface JetonPublic {
  readonly id: string;
  readonly nom: string;
  readonly portees: readonly Portee[];
  readonly expireLe: Date;
  readonly revoqueLe: Date | null;
  readonly creeLe: Date;
}

function controler(n: NouveauJeton): Portee[] {
  const erreurs: { chemin: string; code: string; message?: string }[] = [];
  if (n.nom.length < 1 || n.nom.length > 100) erreurs.push({ chemin: 'nom', code: 'INVALID_LENGTH' });
  if (!Number.isInteger(n.dureeJours) || n.dureeJours < 1 || n.dureeJours > DUREE_MAX_JOURS)
    erreurs.push({ chemin: 'dureeJours', code: 'OUT_OF_RANGE', message: `entre 1 et ${String(DUREE_MAX_JOURS)}` });
  const uniques = [...new Set(n.portees)];
  if (uniques.length === 0) erreurs.push({ chemin: 'portees', code: 'EMPTY' });
  for (const p of uniques)
    if (!(PORTEES as readonly string[]).includes(p))
      erreurs.push({ chemin: 'portees', code: 'UNKNOWN_SCOPE', message: p.slice(0, 64) });
  if (erreurs.length > 0) throw new ErreurMetier('VALIDATION_FAILED', 400, 'jeton invalide', erreurs);
  return uniques as Portee[];
}

/**
 * Crée un jeton ; la valeur en clair n'est renvoyée qu'ici, une seule fois. Seule son empreinte est stockée
 * (ADM-12). État, événement et audit dans la transaction de l'appelant (ADM-13, ADM-06).
 */
export async function creerJeton(
  c: Client,
  x: Contexte,
  n: NouveauJeton,
): Promise<{ jeton: string; public: JetonPublic }> {
  const portees = controler(n);
  const permises = porteesDuRole(await attributionsDe(c, n.creePar, n.organisationId), n.organisationId);
  const hors = portees.filter((p) => !permises.has(p) || (n.parent !== undefined && !n.parent.portees.has(p)));
  if (hors.length > 0) throw new ErreurMetier('SCOPE_INSUFFICIENT', 403, `portées non détenues : ${hors.join(', ')}`);
  // Quota : l'isolation sérialisable interdit à deux créations simultanées de le dépasser ensemble (l'une
  // échoue en conflit de sérialisation : 503 CONFLICT_RETRY, sans effet, à rejouer).
  const actifs = await c.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM jetons_api WHERE organisation_id = $1 AND revoque_le IS NULL AND expire_le > now()',
    [n.organisationId],
  );
  if ((actifs.rows[0]?.n ?? 0) >= JETONS_ACTIFS_MAX)
    throw new ErreurMetier(
      'TOKEN_QUOTA_EXCEEDED',
      409,
      `au plus ${String(JETONS_ACTIFS_MAX)} jetons actifs par organisation`,
    );
  const jeton = fabriquerJeton();
  // L'échéance d'un jeton créé par un jeton ne dépasse jamais celle de son parent.
  const r = await c.query<{ id: string; expire_le: Date; cree_le: Date }>(
    `INSERT INTO jetons_api (organisation_id, cree_par, parent_id, nom, portees, empreinte, expire_le)
     SELECT $1, $2, $7, $3, $4, $5, LEAST(now() + make_interval(days => $6),
                                          coalesce((SELECT expire_le FROM jetons_api WHERE id = $7), 'infinity'))
     RETURNING id, expire_le, cree_le`,
    [n.organisationId, n.creePar, n.nom, portees, empreinte(jeton), n.dureeJours, n.parent?.id ?? null],
  );
  const l = r.rows[0];
  if (!l) throw new Error('jeton non créé');
  await enregistrerEvenement(c, {
    agregatType: 'jeton_api',
    agregatId: l.id,
    version: 1,
    type: 'acces.jeton_cree',
    donnees: { nom: n.nom, portees, expireLe: l.expire_le.toISOString() },
    correlation: x.correlation,
    organisationId: n.organisationId,
  });
  await auditer(c, {
    auteur: x.auteur,
    action: 'jeton_api.creer',
    ressource: `organisation/${n.organisationId}/jeton/${l.id}`,
    apres: { nom: n.nom, portees, expireLe: l.expire_le.toISOString() },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return {
    jeton,
    public: { id: l.id, nom: n.nom, portees, expireLe: l.expire_le, revoqueLe: null, creeLe: l.cree_le },
  };
}

/**
 * API-05 : révocation immédiate et définitive (un déclencheur interdit de l'annuler), en cascade sur tous les
 * jetons créés par ce jeton, chacun avec sa version et son événement (ADM-13).
 */
export async function revoquerJeton(c: Client, x: Contexte, organisationId: string, id: string): Promise<void> {
  const cible = await c.query(
    'SELECT 1 FROM jetons_api WHERE id = $1 AND organisation_id = $2 AND revoque_le IS NULL',
    [id, organisationId],
  );
  if (cible.rowCount !== 1) throw new ErreurMetier('TOKEN_NOT_FOUND', 404, 'jeton introuvable ou déjà révoqué');
  const r = await c.query<{ id: string; version: string }>(
    `WITH RECURSIVE lignee AS (
       SELECT id FROM jetons_api WHERE id = $1
       UNION SELECT j.id FROM jetons_api j JOIN lignee l ON j.parent_id = l.id)
     UPDATE jetons_api j SET revoque_le = now(), version = version + 1
       FROM lignee WHERE j.id = lignee.id AND j.organisation_id = $2 AND j.revoque_le IS NULL
     RETURNING j.id, j.version`,
    [id, organisationId],
  );
  for (const l of r.rows) {
    await enregistrerEvenement(c, {
      agregatType: 'jeton_api',
      agregatId: l.id,
      version: Number(l.version),
      type: 'acces.jeton_revoque',
      donnees: l.id === id ? {} : { cascadeDe: id },
      correlation: x.correlation,
      organisationId,
    });
    await auditer(c, {
      auteur: x.auteur,
      action: 'jeton_api.revoquer',
      ressource: `organisation/${organisationId}/jeton/${l.id}`,
      ...(l.id === id ? {} : { apres: { cascadeDe: id } }),
      ...(x.adresse ? { adresse: x.adresse } : {}),
    });
  }
}

export async function listerJetons(c: Client | pg.Pool, organisationId: string): Promise<JetonPublic[]> {
  const r = await c.query<{
    id: string;
    nom: string;
    portees: Portee[];
    expire_le: Date;
    revoque_le: Date | null;
    cree_le: Date;
  }>('SELECT id, nom, portees, expire_le, revoque_le, cree_le FROM jetons_api WHERE organisation_id = $1 ORDER BY id', [
    organisationId,
  ]);
  return r.rows.map((l) => ({
    id: l.id,
    nom: l.nom,
    portees: l.portees,
    expireLe: l.expire_le,
    revoqueLe: l.revoque_le,
    creeLe: l.cree_le,
  }));
}

/** Principal authentifié par un jeton d'API. */
export interface PrincipalJeton {
  readonly genre: 'jeton';
  readonly id: string;
  readonly organisationId: string;
  readonly utilisateurId: string;
  readonly portees: ReadonlySet<Portee>;
}

const refus = (): ErreurMetier => new ErreurMetier('TOKEN_INVALID', 401, 'jeton absent, invalide, expiré ou révoqué');

/**
 * API-05 : un jeton n'est accepté que s'il est bien formé, connu, ni expiré ni révoqué, et si son créateur est
 * toujours actif et membre de l'organisation, elle-même active (ADM-08 : la suspension coupe l'accès). Aucune
 * mise en cache : une révocation prend effet à la requête suivante. Le motif précis n'est pas divulgué.
 */
export async function authentifierJeton(pool: pg.Pool, jeton: string): Promise<PrincipalJeton> {
  if (!formeValide(jeton)) throw refus();
  const r = await pool.query<{
    id: string;
    organisation_id: string;
    cree_par: string;
    portees: Portee[];
    organisation_etat: string;
    roles: Role[];
  }>(
    `SELECT j.id, j.organisation_id, j.cree_par, j.portees, o.etat AS organisation_etat,
            array(SELECT a.role FROM appartenances a WHERE a.utilisateur_id = j.cree_par
                   AND a.organisation_id = j.organisation_id AND a.supprime_le IS NULL) AS roles
       FROM jetons_api j
       JOIN organisations o ON o.id = j.organisation_id AND o.supprime_le IS NULL
       JOIN utilisateurs u ON u.id = j.cree_par AND u.etat = 'ACTIF' AND u.supprime_le IS NULL
      WHERE j.empreinte = $1 AND j.revoque_le IS NULL AND j.expire_le > now()
        -- Défense en profondeur : aucun ascendant révoqué ou expiré (la révocation est déjà en cascade).
        AND NOT EXISTS (
          WITH RECURSIVE ascendants AS (
            SELECT p.id, p.parent_id, p.revoque_le, p.expire_le FROM jetons_api p WHERE p.id = j.parent_id
            UNION SELECT q.id, q.parent_id, q.revoque_le, q.expire_le FROM jetons_api q JOIN ascendants s ON q.id = s.parent_id)
          SELECT 1 FROM ascendants WHERE revoque_le IS NOT NULL OR expire_le <= now())`,
    [empreinte(jeton)],
  );
  const l = r.rows[0];
  if (!l) throw refus();
  // Portées effectives : celles du jeton que le rôle ACTUEL du créateur accorde encore (ADM-01).
  const permises = porteesDuRole(
    l.roles.map((role) => ({ role, organisationId: l.organisation_id })),
    l.organisation_id,
  );
  const portees = new Set(l.portees.filter((p) => permises.has(p)));
  if (portees.size === 0) throw refus();
  if (l.organisation_etat !== 'ACTIVE') throw new ErreurMetier('ORGANIZATION_SUSPENDED', 403, 'organisation suspendue');
  return { genre: 'jeton', id: l.id, organisationId: l.organisation_id, utilisateurId: l.cree_par, portees };
}

export function exigerPortee(p: PrincipalJeton, portee: Portee): void {
  if (!p.portees.has(portee)) throw new ErreurMetier('SCOPE_INSUFFICIENT', 403, `portée requise : ${portee}`);
}
