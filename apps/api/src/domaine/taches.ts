import { appliquer, autoriser, MACHINES } from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { compteActif } from './compte-plateforme.js';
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
  /**
   * S4-3 — action destructive demandée par un compte de la plateforme (`parametres.demandeur` = `oidc:<sujet>`) :
   * droit de la table (contracts/droits.yaml) que le demandeur doit détenir ENCORE à l'exécution. Un compte
   * suspendu ou rétrogradé entre la demande et l'exécution (la tâche peut attendre ou être reprise) ne voit pas sa
   * demande jouée : refus 403 `REQUESTER_NOT_AUTHORIZED`, sans reprise. Les conditions de la table (double
   * approbation…) relèvent de la route, pas de ce contrôle. Une tâche sans demandeur est une tâche du système.
   */
  readonly droitDemandeur?: string;
  /** Étape idempotente (elle peut être rejouée après une panne) ; écrit dans la transaction fournie. */
  readonly executer: (c: Client, x: Contexte, t: Tache, parametres: Record<string, unknown>) => Promise<void>;
  readonly compenser?: (c: Client, x: Contexte, t: Tache, parametres: Record<string, unknown>) => Promise<void>;
}

/** S4-3 : le demandeur de la tâche est-il encore un compte actif qui détient le droit ? Sinon : refus, audité. */
async function verifierDemandeur(pool: pg.Pool, ex: Executant | undefined, prise: LigneTache): Promise<void> {
  const demandeur = prise.parametres['demandeur'];
  if (ex?.droitDemandeur === undefined || typeof demandeur !== 'string' || !demandeur.startsWith('oidc:')) return;
  const compte = await compteActif(pool, demandeur.slice('oidc:'.length));
  const permis =
    compte !== undefined &&
    autoriser(
      compte.roles.map((role) => ({ role, organisationId: null })),
      ex.droitDemandeur,
      { organisationId: null },
    ).permis;
  if (permis) return;
  await transaction(pool, (c) =>
    auditer(c, {
      auteur: 'systeme:taches',
      action: 'tache.demandeur_refuse',
      ressource: `tache/${prise.id}`,
      apres: { demandeur, droit: ex.droitDemandeur ?? '', compteActif: compte !== undefined },
    }),
  );
  throw new ErreurMetier(
    'REQUESTER_NOT_AUTHORIZED',
    403,
    'le demandeur n’est plus un compte actif habilité à cette action : exécution refusée',
  );
}

const codeDe = (e: unknown): string => (e instanceof ErreurMetier ? e.code : 'INTERNAL');

/**
 * Bail d'exécution (APP-01) : l'exécutant qui prend une tâche en détient un verrou consultatif de SESSION sur une
 * connexion dédiée, pris AVANT que la tâche passe EN_COURS. Un processus mort perd sa connexion, donc son verrou :
 * une tâche EN_COURS (ou en COMPENSATION) dont personne ne détient le verrou est orpheline. Aucune horloge ni
 * colonne de plus : le verrou est la vérité sur « quelqu'un s'en occupe ».
 */
const clesBail = (id: string): [number, number] => {
  const h = id.replaceAll('-', '');
  return [Number.parseInt(h.slice(16, 24), 16) | 0, Number.parseInt(h.slice(24, 32), 16) | 0];
};
const SOUS_ESPACE_BAIL = 7_211;

async function prendreBail(bail: Client, id: string, bloquant: boolean): Promise<boolean> {
  const [a, b] = clesBail(id);
  // Clé de 64 bits (deux entiers) tirée de l'identifiant ; la première moitié est décalée pour ne pas heurter d'autres usages.
  const cles = [a ^ SOUS_ESPACE_BAIL, b];
  if (bloquant) {
    await bail.query('SELECT pg_advisory_lock($1::int, $2::int)', cles);
    return true;
  }
  const r = await bail.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1::int, $2::int) AS ok', cles);
  return r.rows[0]?.ok === true;
}

interface Prise {
  readonly ligne: LigneTache;
  /** Connexion qui détient le bail ; à libérer avec `lacherBail`. */
  readonly bail: Client;
}

async function lacherBail(bail: Client): Promise<void> {
  try {
    await bail.query('SELECT pg_advisory_unlock_all()');
    bail.release();
  } catch {
    // Connexion rompue : jamais remise dans le pool ; le verrou disparaît avec elle.
    bail.release(true);
  }
}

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
  const bail = await pool.connect();
  let prise: LigneTache | undefined;
  try {
    prise = await transaction(pool, async (c) => {
      const r = await c.query<LigneTache>(
        "SELECT * FROM taches WHERE etat = 'EN_FILE' ORDER BY cree_le LIMIT 1 FOR UPDATE SKIP LOCKED",
      );
      const l = r.rows[0];
      if (!l) return undefined;
      // Le bail est pris AVANT la validation de EN_COURS : aucune fenêtre où la tâche serait « orpheline ».
      await prendreBail(bail, l.id, true);
      const xi = { ...x, correlation: l.id.replaceAll('-', '') };
      await transitionner(c, xi, l.id, 'demarrer');
      return { ...l, etat: 'EN_COURS' as const };
    });
  } catch (e) {
    await lacherBail(bail);
    throw e;
  }
  if (prise === undefined) {
    await lacherBail(bail);
    return undefined;
  }
  try {
    await jouer(pool, executants, { ligne: prise, bail }, 'EN_COURS');
    return prise.id;
  } finally {
    await lacherBail(bail);
  }
}

/**
 * Reprise au démarrage (et à chaque tour) des tâches ORPHELINES : EN_COURS ou en COMPENSATION sans bail. Une tâche
 * EN_COURS reprend à l'étape idempotente (une tentative est consommée) ; sans tentative restante, ou si la
 * compensation était en cours, elle est compensée. Ainsi un processus mort ne laisse pas de reliquats (APP-01).
 * Renvoie les tâches reprises.
 */
export async function reprendreOrphelines(
  pool: pg.Pool,
  executants: Readonly<Record<string, Executant>>,
): Promise<string[]> {
  const reprises: string[] = [];
  const candidates = await pool.query<{ id: string }>(
    "SELECT id FROM taches WHERE etat IN ('EN_COURS', 'COMPENSATION') ORDER BY cree_le",
  );
  for (const { id } of candidates.rows) {
    const bail = await pool.connect();
    let libre: boolean;
    try {
      libre = await prendreBail(bail, id, false);
    } catch (e) {
      await lacherBail(bail);
      throw e;
    }
    if (!libre) {
      await lacherBail(bail);
      continue;
    }
    try {
      const ligne = (await pool.query<LigneTache>('SELECT * FROM taches WHERE id = $1', [id])).rows[0];
      if (ligne === undefined || (ligne.etat !== 'EN_COURS' && ligne.etat !== 'COMPENSATION')) continue;
      const x: Contexte = { auteur: 'systeme:taches', correlation: id.replaceAll('-', '') };
      let depart: 'EN_COURS' | 'COMPENSATION' = ligne.etat;
      if (depart === 'EN_COURS') {
        depart = await transaction(pool, async (c) => {
          const t = await c.query<{ tentatives: number }>('SELECT tentatives FROM taches WHERE id = $1', [id]);
          if ((t.rows[0]?.tentatives ?? REPRISES_MAX) < REPRISES_MAX) {
            await transitionner(c, x, id, 'reprendre_etape', 'TASK_ORPHANED');
            return 'EN_COURS' as const;
          }
          await transitionner(c, x, id, 'echouer', 'TASK_ORPHANED');
          return 'COMPENSATION' as const;
        });
      }
      await jouer(pool, executants, { ligne, bail }, depart);
      reprises.push(id);
    } finally {
      await lacherBail(bail);
    }
  }
  return reprises;
}

/** Joue (ou rejoue) une tâche dont l'appelant détient le bail : étapes, reprises, compensation. */
async function jouer(
  pool: pg.Pool,
  executants: Readonly<Record<string, Executant>>,
  { ligne: prise }: Prise,
  depart: 'EN_COURS' | 'COMPENSATION',
): Promise<void> {
  const x: Contexte = { auteur: 'systeme:taches', correlation: '' };
  // L'exécutant agit au nom du demandeur s'il est connu (ADM-06) ; sinon au nom du système.
  const demandeur = typeof prise.parametres['demandeur'] === 'string' ? prise.parametres['demandeur'] : undefined;
  const correlation = typeof prise.parametres['correlation'] === 'string' ? prise.parametres['correlation'] : undefined;
  const xi: Contexte = {
    auteur: demandeur !== undefined ? `${demandeur} (tâche ${prise.id})` : x.auteur,
    correlation: correlation ?? prise.id.replaceAll('-', ''),
  };
  const ex = executants[prise.type];
  const compenser = async (): Promise<void> => {
    try {
      await transaction(pool, async (c) => {
        await ex?.compenser?.(c, xi, enTache(prise), prise.parametres);
        await transitionner(c, xi, prise.id, 'terminer');
      });
    } catch (ec) {
      await transaction(pool, (c) => transitionner(c, xi, prise.id, 'echouer', codeDe(ec)));
    }
  };
  if (depart === 'COMPENSATION') {
    await compenser();
    return;
  }
  for (;;) {
    try {
      if (ex === undefined) throw new ErreurMetier('JOB_TYPE_UNKNOWN', 500, `aucun exécutant pour ${prise.type}`);
      await verifierDemandeur(pool, ex, prise);
      await transaction(pool, async (c) => {
        await ex.executer(c, xi, enTache(prise), prise.parametres);
        await transitionner(c, xi, prise.id, 'reussir');
      });
      return;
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
      await compenser();
      return;
    }
  }
}
