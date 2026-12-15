import type { Manifeste } from '@souverainnet/contracts';
import { transaction, type Client } from '../donnees/base.js';
import { changerEtatApplication, type Moteur } from './applications.js';
import { attendrePret, objetsCharge } from './deploiement.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';
import { analyserSource } from './source-deploiement.js';

/**
 * ADM-08 — suspension d'un locataire SANS DESTRUCTION.
 *
 * Ce que la suspension fait : l'organisation passe à SUSPENDUE (machine « organisation »), chacune de ses
 * applications suspendables passe à SUSPENDUE (machine « application ») avec son état d'avant consigné
 * (migration 0037), ses instances sont arrêtées dans la grappe, et la passerelle sert une page d'information à la
 * place de ses sites (passerelles.ts : `suspendu`, calculé depuis ce même registre).
 *
 * Ce qu'elle ne fait JAMAIS : supprimer un espace, un volume, une base, un objet, une route, un nom, une
 * application. Arrêter les instances = mettre le nombre de réplicas à 0 ; l'espace de noms (donc ses volumes) et
 * les services de données restent. La suppression d'un locataire suit APP-02 (organisations.ts).
 *
 * Réactivation : chaque application SUSPENDUE reprend EXACTEMENT son état d'avant (ARRETEE reste ARRETEE,
 * DESACTIVEE reste DESACTIVEE) ; ses instances ne sont relancées que si elle tournait.
 *
 * Applications en cours d'opération au moment de la suspension (limite connue, éprouvée par les tests) :
 *  - PROVISIONNEMENT, MISE_A_JOUR, RETOUR_ARRIERE : la machine ne les suspend pas. L'ACCÈS est coupé tout de suite
 *    (la page d'information dépend de l'état de l'ORGANISATION, pas de celui de l'application). L'opération en vol
 *    s'achève (EN_SERVICE) ; ses instances tournent alors jusqu'au prochain tour de `reconcilierSuspensions` (15 s
 *    par défaut dans principal.ts), qui suspend l'application (rattrapage) et met ses réplicas à 0.
 *  - ECHEC : non suspendue, rien n'est à arrêter (la compensation a retiré ce qui avait été créé) ; seule la
 *    suppression (APP-02) est livrée. La reprise (événement `reprendre`, ECHEC → PROVISIONNEMENT) n'a aucune route
 *    aujourd'hui, mais `changerEtatApplication` la refuse déjà tant que l'organisation est suspendue (403).
 *  - Entre la fin de l'opération et le rattrapage (au plus un tour), l'application est EN_SERVICE dans une organisation
 *    suspendue : `demanderAction` (hors suppression) et `demanderMiseAJour` refusent alors (403
 *    ORGANIZATION_SUSPENDED) de la relancer ; l'accès reste coupé par la page d'information.
 *  - Réactivation : une application jamais suspendue (opération en vol) n'est pas touchée, et la suspension close
 *    n'est plus rattrapée.
 */

/** États que la machine « application » sait suspendre. */
export const ETATS_SUSPENDABLES = ['EN_SERVICE', 'DEGRADEE', 'ARRETEE', 'DESACTIVEE'] as const;
type EtatAvant = (typeof ETATS_SUSPENDABLES)[number];

/** Pour revenir à l'état d'avant depuis EN_SERVICE (où `reactiver` conduit) : l'événement qui y mène. */
const RETOUR: Readonly<Record<EtatAvant, string | null>> = {
  EN_SERVICE: null,
  DEGRADEE: 'degrader',
  ARRETEE: 'arreter',
  DESACTIVEE: 'desactiver',
};

interface LigneApp {
  id: string;
  etat: string;
}

async function suspendreUne(c: Client, x: Contexte, suspension: string, app: LigneApp): Promise<void> {
  await c.query('INSERT INTO suspensions_application (suspension_id, application_id, etat_avant) VALUES ($1, $2, $3)', [
    suspension,
    app.id,
    app.etat,
  ]);
  await changerEtatApplication(c, x, app.id, 'suspendre');
}

/**
 * Partie « base » de la suspension, dans la transaction qui a changé l'état de l'organisation (ADM-13) : ouvre la
 * suspension et suspend chaque application suspendable. Une application en cours d'opération (provisionnement,
 * mise à jour) n'est pas suspendable : `reconcilierSuspensions` la rattrape dès qu'elle l'est — l'accès, lui, est
 * déjà coupé, car la page d'information dépend de l'état de l'ORGANISATION.
 */
export async function suspendreApplications(
  c: Client,
  x: Contexte,
  organisationId: string,
  motif?: string,
): Promise<string> {
  const s = await c.query<{ id: string }>(
    'INSERT INTO suspensions_locataire (organisation_id, demandeur, motif) VALUES ($1, $2, $3) RETURNING id',
    [organisationId, x.auteur, motif ?? null],
  );
  const suspension = s.rows[0]?.id;
  if (suspension === undefined) throw new Error('suspension non enregistrée');
  const apps = await c.query<LigneApp>(
    'SELECT id, etat FROM applications WHERE organisation_id = $1 AND etat = ANY($2::text[]) ORDER BY id FOR UPDATE',
    [organisationId, ETATS_SUSPENDABLES],
  );
  for (const a of apps.rows) await suspendreUne(c, x, suspension, a);
  return suspension;
}

/**
 * Réactivation, partie « base » : chaque application suspendue par cette suspension retrouve son état d'avant ;
 * la suspension est close. Une application supprimée depuis (APP-02) n'est pas touchée.
 */
export async function reactiverApplications(c: Client, x: Contexte, organisationId: string): Promise<number> {
  const s = await c.query<{ id: string }>(
    'SELECT id FROM suspensions_locataire WHERE organisation_id = $1 AND reactivee_le IS NULL FOR UPDATE',
    [organisationId],
  );
  const suspension = s.rows[0]?.id;
  if (suspension === undefined) return 0;
  const lignes = await c.query<{ id: string; application_id: string; etat_avant: EtatAvant; etat: string }>(
    `SELECT sa.id, sa.application_id, sa.etat_avant, a.etat
       FROM suspensions_application sa JOIN applications a ON a.id = sa.application_id
      WHERE sa.suspension_id = $1 AND sa.restauree_le IS NULL ORDER BY sa.application_id FOR UPDATE OF a, sa`,
    [suspension],
  );
  let rendues = 0;
  for (const l of lignes.rows) {
    if (l.etat === 'SUSPENDUE') {
      await changerEtatApplication(c, x, l.application_id, 'reactiver');
      const retour = RETOUR[l.etat_avant];
      if (retour !== null) await changerEtatApplication(c, x, l.application_id, retour);
      rendues++;
    }
    // Une application qui n'est plus suspendue (supprimée entre-temps) n'a plus rien à rétablir ni à relancer.
    await c.query(
      `UPDATE suspensions_application SET restauree_le = now(),
              redemarree_le = CASE WHEN $2 THEN redemarree_le ELSE now() END WHERE id = $1`,
      [l.id, l.etat === 'SUSPENDUE'],
    );
  }
  await c.query('UPDATE suspensions_locataire SET reactivee_le = now() WHERE id = $1', [suspension]);
  return rendues;
}

export type MoteurSuspension = Pick<Moteur, 'pool' | 'grappe' | 'registreInterne' | 'options' | 'delaiPretMs'>;

interface LigneConvergence {
  id: string;
  application_id: string;
  etat_avant: EtatAvant;
  etat: string;
  identifiant_technique: string;
  classe: string;
  manifeste: Manifeste;
  arretee_le: Date | null;
  restauree_le: Date | null;
  redemarree_le: Date | null;
}

export interface BilanSuspension {
  readonly rattrapees: number;
  readonly arretees: number;
  readonly redemarrees: number;
}

/**
 * Convergence de la grappe vers le registre (INV-05, INV-07 : rejouable). La base dit ce qui est suspendu ; ici on
 * y aligne les instances.
 *  1. rattrapage : application d'une organisation suspendue devenue suspendable depuis (fin d'une mise à jour…) ;
 *  2. arrêt : réplicas à 0 pour chaque application SUSPENDUE (l'espace, ses volumes et ses données restent) ;
 *  3. remise en service : application réactivée qui tournait avant — réplicas de sa classe, attente de la sonde.
 * Un échec sur une application n'empêche pas les autres ; il est relevé à la fin pour être réessayé.
 */
export async function reconcilierSuspensions(
  m: MoteurSuspension,
  x: Contexte,
  /** Limite la convergence à un locataire (essais, reprise ciblée) ; absent : tous. */
  organisationId?: string,
): Promise<BilanSuspension> {
  const erreurs: unknown[] = [];
  let rattrapees = 0;
  let arretees = 0;
  let redemarrees = 0;
  const opt = m.options ?? {};

  // 1. Rattrapage.
  const aRattraper = await m.pool.query<{ organisation_id: string; id: string; etat: string; suspension: string }>(
    `SELECT a.organisation_id, a.id, a.etat, s.id AS suspension
       FROM applications a
       JOIN organisations o ON o.id = a.organisation_id AND o.etat = 'SUSPENDUE'
       JOIN suspensions_locataire s ON s.organisation_id = o.id AND s.reactivee_le IS NULL
      WHERE a.etat = ANY($1::text[])
        AND ($2::uuid IS NULL OR a.organisation_id = $2::uuid)
        AND NOT EXISTS (SELECT 1 FROM suspensions_application sa WHERE sa.suspension_id = s.id AND sa.application_id = a.id)`,
    [ETATS_SUSPENDABLES, organisationId ?? null],
  );
  for (const a of aRattraper.rows) {
    try {
      const faite = await transaction(m.pool, async (c) => {
        // Le registre peut avoir changé depuis la lecture : la suspension doit être TOUJOURS ouverte (verrou pris
        // avant celui de l'application, dans l'ordre de `reactiverApplications`). Sinon l'application resterait
        // suspendue, rattachée à une suspension close, dans une organisation redevenue ACTIVE.
        const ouverte = await c.query(
          'SELECT 1 FROM suspensions_locataire WHERE id = $1 AND reactivee_le IS NULL FOR UPDATE',
          [a.suspension],
        );
        if (ouverte.rowCount === 0) return false;
        const l = await c.query<LigneApp>('SELECT id, etat FROM applications WHERE id = $1 FOR UPDATE', [a.id]);
        const app = l.rows[0];
        if (app === undefined || !(ETATS_SUSPENDABLES as readonly string[]).includes(app.etat)) return false;
        await suspendreUne(c, x, a.suspension, app);
        return true;
      });
      if (faite) rattrapees++;
    } catch (e) {
      erreurs.push(e);
    }
  }

  const lignes = await m.pool.query<LigneConvergence>(
    `SELECT sa.id, sa.application_id, sa.etat_avant, a.etat, a.identifiant_technique, a.classe, a.manifeste,
            sa.arretee_le, sa.restauree_le, sa.redemarree_le
       FROM suspensions_application sa JOIN applications a ON a.id = sa.application_id
      WHERE ((sa.arretee_le IS NULL AND a.etat = 'SUSPENDUE')
         OR (sa.restauree_le IS NOT NULL AND sa.redemarree_le IS NULL))
        AND ($1::uuid IS NULL OR a.organisation_id = $1::uuid)
      ORDER BY sa.cree_le, sa.id`,
    [organisationId ?? null],
  );
  for (const l of lignes.rows) {
    try {
      const id = l.identifiant_technique;
      const source = analyserSource(l.manifeste.spec['source'], m.registreInterne);
      if (source.type !== 'image') throw new ErreurMetier('SOURCE_INVALID', 422, 'source non image');
      if (l.arretee_le === null && l.etat === 'SUSPENDUE') {
        // Arrêt : le nombre de réplicas passe à 0 ; rien d'autre n'est touché.
        if (l.classe !== 'statique')
          await m.grappe.appliquer(objetsCharge(id, l.manifeste, source.reference, { ...opt, instances: 0 }));
        await m.pool.query('UPDATE suspensions_application SET arretee_le = now() WHERE id = $1', [l.id]);
        arretees++;
      } else if (l.restauree_le !== null && l.redemarree_le === null) {
        const tournait = l.etat === 'EN_SERVICE' || l.etat === 'DEGRADEE' || l.etat === 'DESACTIVEE';
        if (tournait && l.classe !== 'statique') {
          await m.grappe.appliquer(objetsCharge(id, l.manifeste, source.reference, opt));
          if ((await attendrePret(m.grappe, id, source.reference, m.delaiPretMs ?? 240_000)) !== 'pret')
            throw new ErreurMetier(
              'DEPLOYMENT_NOT_READY',
              504,
              'réactivation : la sonde de disponibilité n’a pas réussi',
            );
        }
        await m.pool.query('UPDATE suspensions_application SET redemarree_le = now() WHERE id = $1', [l.id]);
        redemarrees++;
      }
    } catch (e) {
      erreurs.push(e);
    }
  }
  if (erreurs.length > 0)
    throw new AggregateError(erreurs, `suspension : ${String(erreurs.length)} application(s) non convergée(s)`);
  return { rattrapees, arretees, redemarrees };
}
