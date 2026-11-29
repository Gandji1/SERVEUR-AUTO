import { appliquer, MACHINES } from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

/**
 * API-04 : une opération longue répond 202 avec une tâche suivie (GET /jobs/{id}). Les transitions suivent la
 * machine du contrat (contracts/machines/tache.json) — aucune autre table de transitions (INV-05). Chaque
 * transition est une version de la tâche avec son événement (ADM-13), donc visible en temps réel (API-06).
 */
export type EtatTache = 'EN_FILE' | 'EN_COURS' | 'COMPENSATION' | 'REUSSIE' | 'COMPENSEE' | 'ANNULEE' | 'ECHOUEE';

export interface Tache {
  readonly id: string;
  readonly organisationId: string | null;
  readonly type: string;
  readonly etat: EtatTache;
  readonly ressourceId: string | null;
  readonly tentatives: number;
  readonly erreurCode: string | null;
  readonly creeLe: Date;
}

export const REPRISES_MAX = 3;

export async function creerTache(
  c: Client,
  x: Contexte,
  n: { organisationId: string | null; type: string; parametres?: Record<string, unknown>; ressourceId?: string },
): Promise<string> {
  const r = await c.query<{ id: string }>(
    'INSERT INTO taches (organisation_id, type, parametres, ressource_id) VALUES ($1, $2, $3, $4) RETURNING id',
    [n.organisationId, n.type, JSON.stringify(n.parametres ?? {}), n.ressourceId ?? null],
  );
  const id = r.rows[0]?.id;
  if (id === undefined) throw new Error('tâche non créée');
  await enregistrerEvenement(c, {
    agregatType: 'tache',
    agregatId: id,
    version: 1,
    type: 'tache.en_file',
    donnees: { type: n.type, ...(n.ressourceId !== undefined ? { ressourceId: n.ressourceId } : {}) },
    correlation: x.correlation,
    ...(n.organisationId !== null ? { organisationId: n.organisationId } : {}),
  });
  return id;
}

/** Applique un événement de la machine « tache » sous verrou de ligne ; refuse toute transition non prévue. */
export async function transitionner(
  c: Client,
  x: Contexte,
  id: string,
  evenement: string,
  erreurCode?: string,
): Promise<EtatTache> {
  const a = await c.query<{ etat: EtatTache; organisation_id: string | null; tentatives: number }>(
    'SELECT etat, organisation_id, tentatives FROM taches WHERE id = $1 FOR UPDATE',
    [id],
  );
  const t = a.rows[0];
  if (!t) throw new ErreurMetier('JOB_NOT_FOUND', 404, 'tâche introuvable');
  const r = appliquer(MACHINES.tache, t.etat, evenement);
  if (!r.ok) throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, r.detail);
  if (r.transition.garde === 'tentatives_restantes' && t.tentatives >= REPRISES_MAX)
    throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, 'plus de reprise possible');
  const vers = r.etat as EtatTache;
  const u = await c.query<{ version: string }>(
    `UPDATE taches SET etat = $2, version = version + 1, maj_le = now(),
            tentatives = tentatives + CASE WHEN $3 = 'reprendre_etape' THEN 1 ELSE 0 END,
            erreur_code = coalesce($4, erreur_code)
      WHERE id = $1 RETURNING version`,
    [id, vers, evenement, erreurCode ?? null],
  );
  await enregistrerEvenement(c, {
    agregatType: 'tache',
    agregatId: id,
    version: Number(u.rows[0]?.version),
    type: `tache.${vers.toLowerCase()}`,
    donnees: { avant: t.etat, apres: vers, ...(erreurCode !== undefined ? { erreur: erreurCode } : {}) },
    correlation: x.correlation,
    ...(t.organisation_id !== null ? { organisationId: t.organisation_id } : {}),
  });
  if (r.transition.effets?.includes('alerte_humaine'))
    await auditer(c, {
      auteur: x.auteur,
      action: 'tache.alerte_humaine',
      ressource: `tache/${id}`,
      apres: { erreur: erreurCode ?? null },
    });
  return vers;
}

interface LigneTache {
  id: string;
  organisation_id: string | null;
  type: string;
  etat: EtatTache;
  ressource_id: string | null;
  tentatives: number;
  erreur_code: string | null;
  cree_le: Date;
  parametres: Record<string, unknown>;
}
const enTache = (l: LigneTache): Tache => ({
  id: l.id,
  organisationId: l.organisation_id,
  type: l.type,
  etat: l.etat,
  ressourceId: l.ressource_id,
  tentatives: l.tentatives,
  erreurCode: l.erreur_code,
  creeLe: l.cree_le,
});

/** Lecture cloisonnée : la tâche d'une autre organisation est introuvable (404), pas interdite (aucune fuite). */
export async function lireTache(pool: pg.Pool, id: string, organisationId: string | null): Promise<Tache> {
  const r = await pool.query<LigneTache>(
    'SELECT * FROM taches WHERE id = $1 AND organisation_id IS NOT DISTINCT FROM $2',
    [id, organisationId],
  );
  const l = r.rows[0];
  if (!l) throw new ErreurMetier('JOB_NOT_FOUND', 404, 'tâche introuvable');
  return enTache(l);
}

export interface Executant {
  /** Étape idempotente (elle peut être rejouée après une panne) ; écrit dans la transaction fournie. */
  readonly executer: (c: Client, x: Contexte, t: Tache, parametres: Record<string, unknown>) => Promise<void>;
  readonly compenser?: (c: Client, x: Contexte, t: Tache, parametres: Record<string, unknown>) => Promise<void>;
}

const codeDe = (e: unknown): string => (e instanceof ErreurMetier ? e.code : 'INTERNAL');

/**
 * Exécute une tâche en file (SKIP LOCKED : plusieurs exécuteurs sans double prise). Échec : reprise jusqu'à
 * REPRISES_MAX, puis compensation ; une compensation en échec mène à ECHOUEE avec alerte humaine (audit).
 * Renvoie l'identifiant traité, ou undefined si la file est vide.
 */
export async function executerSuivante(
  pool: pg.Pool,
  executants: Readonly<Record<string, Executant>>,
): Promise<string | undefined> {
  const x: Contexte = { auteur: 'systeme:taches', correlation: '' };
  const prise = await transaction(pool, async (c) => {
    const r = await c.query<LigneTache>(
      "SELECT * FROM taches WHERE etat = 'EN_FILE' ORDER BY cree_le LIMIT 1 FOR UPDATE SKIP LOCKED",
    );
    const l = r.rows[0];
    if (!l) return undefined;
    const xi = { ...x, correlation: l.id.replaceAll('-', '') };
    await transitionner(c, xi, l.id, 'demarrer');
    return { ...l, etat: 'EN_COURS' as const };
  });
  if (prise === undefined) return undefined;
  // L'exécutant agit au nom du demandeur s'il est connu (ADM-06) ; sinon au nom du système.
  const demandeur = typeof prise.parametres['demandeur'] === 'string' ? prise.parametres['demandeur'] : undefined;
  const correlation = typeof prise.parametres['correlation'] === 'string' ? prise.parametres['correlation'] : undefined;
  const xi: Contexte = {
    auteur: demandeur !== undefined ? `${demandeur} (tâche ${prise.id})` : x.auteur,
    correlation: correlation ?? prise.id.replaceAll('-', ''),
  };
  const ex = executants[prise.type];
  for (;;) {
    try {
      if (ex === undefined) throw new ErreurMetier('JOB_TYPE_UNKNOWN', 500, `aucun exécutant pour ${prise.type}`);
      await transaction(pool, async (c) => {
        await ex.executer(c, xi, enTache(prise), prise.parametres);
        await transitionner(c, xi, prise.id, 'reussir');
      });
      return prise.id;
    } catch (e) {
      const code = codeDe(e);
      const reprise = ex !== undefined && !(e instanceof ErreurMetier && e.statut < 500);
      const encore = await transaction(pool, async (c) => {
        const t = await c.query<{ tentatives: number }>('SELECT tentatives FROM taches WHERE id = $1', [prise.id]);
        if (reprise && (t.rows[0]?.tentatives ?? REPRISES_MAX) < REPRISES_MAX) {
          await transitionner(c, xi, prise.id, 'reprendre_etape', code);
          return true;
        }
        await transitionner(c, xi, prise.id, 'echouer', code);
        return false;
      });
      if (encore) continue;
      try {
        await transaction(pool, async (c) => {
          await ex?.compenser?.(c, xi, enTache(prise), prise.parametres);
          await transitionner(c, xi, prise.id, 'terminer');
        });
      } catch (ec) {
        await transaction(pool, (c) => transitionner(c, xi, prise.id, 'echouer', codeDe(ec)));
      }
      return prise.id;
    }
  }
}
