import { createHash } from 'node:crypto';
import { appliquer, MACHINES } from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

/**
 * T2-14 — EXP-05, EXP-06, TST-39, ENG-10 : gestion des changements et porte de la pré-production.
 *
 * Un changement suit contracts/machines/changement.json (INV-05) : demande, évaluation du risque avec plan de
 * retour arrière OBLIGATOIRE et fenêtre, essai en pré-production (mini-grappe de trois machines aux versions de la
 * production, retour arrière mesuré), approbation HUMAINE distincte du demandeur, déclenchement hors gel.
 *
 * Ce module n'applique RIEN en production (ENG-10) : il enregistre qu'un humain a déclenché un changement que la
 * règle autorisait ; la chaîne approuvée qui modifie la production n'est pas ici. Chaque règle est contrôlée deux
 * fois : ici (erreur à code stable) et par la base (migration 0036), qui refuse aussi une écriture SQL directe.
 */

/** Identité issue d'une session du panneau (OIDC, second facteur) : la seule qui puisse approuver ou déclencher. */
const SESSION_HUMAINE = /^oidc:[^\s]{1,190}$/;
export const PLAN_RETOUR_ARRIERE_MIN = 10;
export const URGENCE_JUSTIFICATION_MIN = 20;
export const FENETRE_MAX_MS = 7 * 86_400_000;
export const GEL_MAX_MS = 90 * 86_400_000;

export type Risque = 'faible' | 'moyen' | 'eleve' | 'critique';
export type CibleChangement = 'application' | 'parametre' | 'manifeste' | 'infrastructure';
export type EtatChangement = keyof typeof MACHINES.changement.etats;

export function estSessionHumaine(auteur: string): boolean {
  return SESSION_HUMAINE.test(auteur);
}

const normalise = (s: string): string => s.trim().toLowerCase();

/** EXP-06 : approbation renforcée (deux approbateurs distincts) pour l'urgence et les risques élevé ou critique. */
export function approbationsRequises(urgent: boolean, risque: Risque | null): 1 | 2 {
  return urgent || risque === 'eleve' || risque === 'critique' ? 2 : 1;
}

/** Empreinte d'un contenu de changement : texte tel quel, ou JSON canonique (clés triées) d'un objet. */
export function empreinteChangement(contenu: string | object): string {
  const trier = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(trier)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, x]) => [k, trier(x)]),
          )
        : v;
  const texte = typeof contenu === 'string' ? contenu : JSON.stringify(trier(contenu));
  return `sha256:${createHash('sha256').update(texte, 'utf8').digest('hex')}`;
}

/** ENG-10, E-32 §3 : l'approbateur est une session humaine et n'est pas le demandeur. Renvoie le code de refus. */
export function controlerApprobation(
  demandeur: string,
  approbateur: string,
): 'APPROBATEUR_NON_HUMAIN' | 'AUTO_APPROBATION' | null {
  if (!estSessionHumaine(approbateur)) return 'APPROBATEUR_NON_HUMAIN';
  if (normalise(approbateur) === normalise(demandeur)) return 'AUTO_APPROBATION';
  return null;
}

export interface Periode {
  readonly debut: Date;
  readonly fin: Date;
}

export interface DonneesDeclenchement {
  readonly urgent: boolean;
  readonly risque: Risque | null;
  readonly demandeur: string;
  readonly empreinte: string;
  readonly fenetre: Periode | null;
  /** Empreintes de changement pour lesquelles une preuve de passage existe. */
  readonly empreintesProuvees: readonly string[];
  readonly approbateurs: readonly string[];
  readonly gels: readonly Periode[];
  readonly declencheur: string;
  readonly maintenant: Date;
}

export type Refus =
  | 'PREUVE_PREPRODUCTION_ABSENTE'
  | 'APPROBATION_INSUFFISANTE'
  | 'HORS_FENETRE'
  | 'PERIODE_DE_GEL'
  | 'DECLENCHEUR_NON_HUMAIN';

/** EXP-05, EXP-06, ENG-10 : motifs de refus d'un déclenchement en production ; vide si la règle l'autorise. */
export function controlerDeclenchement(d: DonneesDeclenchement): Refus[] {
  const refus: Refus[] = [];
  if (!d.empreintesProuvees.includes(d.empreinte)) refus.push('PREUVE_PREPRODUCTION_ABSENTE');
  const humains = new Set(
    d.approbateurs.filter((a) => controlerApprobation(d.demandeur, a) === null).map((a) => normalise(a)),
  );
  if (humains.size < approbationsRequises(d.urgent, d.risque)) refus.push('APPROBATION_INSUFFISANTE');
  const t = d.maintenant.getTime();
  if (d.fenetre === null || t < d.fenetre.debut.getTime() || t > d.fenetre.fin.getTime()) refus.push('HORS_FENETRE');
  if (!d.urgent && d.gels.some((g) => g.debut.getTime() <= t && t < g.fin.getTime())) refus.push('PERIODE_DE_GEL');
  if (!estSessionHumaine(d.declencheur)) refus.push('DECLENCHEUR_NON_HUMAIN');
  return refus;
}

const REFUS: Readonly<Record<Refus, readonly [string, number, string]>> = {
  PREUVE_PREPRODUCTION_ABSENTE: [
    'CHANGE_PREPRODUCTION_REQUIRED',
    409,
    'aucune preuve de passage en pré-production pour l’empreinte de ce changement (EXP-05)',
  ],
  APPROBATION_INSUFFISANTE: ['CHANGE_APPROVAL_REQUIRED', 409, 'approbation humaine insuffisante (EXP-06, ENG-10)'],
  HORS_FENETRE: ['CHANGE_OUTSIDE_WINDOW', 409, 'hors de la fenêtre du changement (EXP-06)'],
  PERIODE_DE_GEL: ['CHANGE_FREEZE', 409, 'période de gel : aucun changement non urgent (EXP-06)'],
  DECLENCHEUR_NON_HUMAIN: ['CHANGE_TRIGGER_NOT_HUMAN', 403, 'seul un humain authentifié déclenche (ENG-10)'],
};

function refuser(r: Refus): ErreurMetier {
  const [code, statut, message] = REFUS[r];
  return new ErreurMetier(code, statut, message);
}

/** Contraintes de la base (migration 0036) rendues en erreurs métier à code stable. */
const CONTRAINTES: Readonly<Record<string, readonly [string, number, string]>> = {
  approbations_changement_distincte: [
    'CHANGE_SELF_APPROVAL',
    403,
    'le demandeur ne peut pas approuver son changement (ENG-10)',
  ],
  approbations_changement_une_par_personne: ['CHANGE_ALREADY_APPROVED', 409, 'cette personne a déjà approuvé'],
  changements_preuve: ['CHANGE_PREPRODUCTION_REQUIRED', 409, 'preuve de passage en pré-production absente (EXP-05)'],
  changements_approbation: ['CHANGE_APPROVAL_REQUIRED', 409, 'approbation humaine insuffisante (EXP-06, ENG-10)'],
  changements_fenetre: ['CHANGE_OUTSIDE_WINDOW', 409, 'hors de la fenêtre du changement (EXP-06)'],
  changements_gel: ['CHANGE_FREEZE', 409, 'période de gel : aucun changement non urgent (EXP-06)'],
  preuves_preproduction_empreinte: ['CHANGE_PROOF_MISMATCH', 409, 'la preuve porte sur un autre contenu (EXP-05)'],
  preuves_preproduction_retour_identique: [
    'CHANGE_ROLLBACK_NOT_IDENTICAL',
    422,
    'le retour arrière ne retrouve pas l’état initial (TST-39)',
  ],
  preuves_preproduction_memes_versions: [
    'CHANGE_VERSIONS_DIFFER',
    422,
    'la pré-production n’a pas les versions de la production (EXP-05)',
  ],
  preuves_preproduction_changement_visible: [
    'CHANGE_NO_EFFECT',
    422,
    'le changement n’a produit aucun effet mesuré (TST-39)',
  ],
  preuves_preproduction_trois_machines_pretes: [
    'CHANGE_PREPRODUCTION_INCOMPLETE',
    422,
    'trois machines prêtes exigées (EXP-05)',
  ],
  changements_urgence_justifiee: ['CHANGE_URGENCY_UNJUSTIFIED', 422, 'une urgence se justifie par écrit (EXP-06)'],
  changements_evalue: [
    'CHANGE_ROLLBACK_PLAN_REQUIRED',
    422,
    'évaluation, plan de retour arrière et fenêtre obligatoires (EXP-06)',
  ],
};

function traduire(e: unknown): unknown {
  const c = (e as { constraint?: string }).constraint;
  const t = c === undefined ? undefined : CONTRAINTES[c];
  if (t !== undefined) return new ErreurMetier(t[0], t[1], t[2]);
  return e;
}

async function avecTraduction<T>(travail: () => Promise<T>): Promise<T> {
  try {
    return await travail();
  } catch (e) {
    throw traduire(e);
  }
}

interface LigneChangement {
  readonly id: string;
  readonly etat: EtatChangement;
  readonly demandeur: string;
  readonly empreinte: string;
  readonly urgent: boolean;
  readonly risque: Risque | null;
  readonly fenetre_debut: Date | null;
  readonly fenetre_fin: Date | null;
}

async function charger(c: Client, id: string): Promise<LigneChangement> {
  const r = await c.query<LigneChangement>(
    `SELECT id, etat, demandeur, empreinte, urgent, risque, fenetre_debut, fenetre_fin
       FROM changements WHERE id = $1 FOR UPDATE`,
    [id],
  );
  const l = r.rows[0];
  if (l === undefined) throw new ErreurMetier('CHANGE_NOT_FOUND', 404, 'changement introuvable');
  return l;
}

interface Fait {
  readonly action: string;
  readonly etatAvant?: string | null;
  readonly etatApres?: string | null;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** EXP-06, OBS-12 : le fait entre au journal chaîné des changements ET au journal d'audit, dans la transaction. */
async function journaliser(
  c: Client,
  x: Contexte,
  ressource: string,
  changementId: string | null,
  f: Fait,
): Promise<void> {
  await c.query(
    `INSERT INTO journal_changements (changement_id, ressource, auteur, action, etat_avant, etat_apres, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      changementId,
      ressource,
      x.auteur,
      f.action,
      f.etatAvant ?? null,
      f.etatApres ?? null,
      JSON.stringify(f.details ?? {}),
    ],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: `changement.${f.action}`,
    ressource,
    apres: { etat: f.etatApres ?? null, ...(f.details ?? {}) },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
}

async function transiter(
  c: Client,
  x: Contexte,
  l: LigneChangement,
  evenement: string,
  miseAJour: Readonly<Record<string, unknown>>,
  details: Readonly<Record<string, unknown>> = {},
): Promise<EtatChangement> {
  const r = appliquer(MACHINES.changement, l.etat, evenement);
  if (!r.ok) throw new ErreurMetier('CHANGE_TRANSITION_FORBIDDEN', 409, r.detail);
  const colonnes = Object.keys(miseAJour);
  const valeurs = colonnes.map((k) => miseAJour[k]);
  await avecTraduction(() =>
    c.query(
      `UPDATE changements SET etat = $2${colonnes.map((k, i) => `, ${k} = $${String(i + 3)}`).join('')} WHERE id = $1`,
      [l.id, r.etat, ...valeurs],
    ),
  );
  await journaliser(c, x, `changement/${l.id}`, l.id, {
    action: evenement,
    etatAvant: l.etat,
    etatApres: r.etat,
    details,
  });
  return r.etat;
}

export interface DemandeChangement {
  readonly titre: string;
  readonly description: string;
  readonly cible: CibleChangement;
  /** Empreinte du contenu du changement (empreinteChangement) : la preuve de pré-production y est liée. */
  readonly empreinte: string;
  readonly urgent?: boolean;
  /** Obligatoire, d'au moins 20 caractères, si le changement est urgent. */
  readonly justificationUrgence?: string;
}

/** EXP-06 : demande de changement. Le demandeur est l'auteur du contexte (humain ou agent : il prépare, ENG-10). */
export async function demanderChangement(c: Client, x: Contexte, d: DemandeChangement): Promise<string> {
  const urgent = d.urgent === true;
  if (urgent && (d.justificationUrgence ?? '').trim().length < URGENCE_JUSTIFICATION_MIN)
    throw new ErreurMetier('CHANGE_URGENCY_UNJUSTIFIED', 422, 'une urgence se justifie par écrit (EXP-06)');
  if (!urgent && d.justificationUrgence !== undefined)
    throw new ErreurMetier('CHANGE_URGENCY_UNJUSTIFIED', 422, 'justification d’urgence sans urgence');
  const r = await avecTraduction(() =>
    c.query<{ id: string }>(
      `INSERT INTO changements (titre, description, cible, empreinte, demandeur, urgent, justification_urgence)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        d.titre,
        d.description,
        d.cible,
        d.empreinte,
        x.auteur,
        urgent,
        urgent ? (d.justificationUrgence ?? null) : null,
      ],
    ),
  );
  const id = r.rows[0]?.id;
  if (id === undefined) throw new Error('changement non créé');
  await journaliser(c, x, `changement/${id}`, id, {
    action: 'demande',
    etatApres: 'DEMANDEE',
    details: { cible: d.cible, empreinte: d.empreinte, urgent },
  });
  return id;
}

export interface EvaluationChangement {
  readonly risque: Risque;
  readonly evaluation: string;
  /** Obligatoire (EXP-06) : comment revenir à l'état initial. */
  readonly planRetourArriere: string;
  readonly fenetre: Periode;
}

/** EXP-06 : évaluation du risque, plan de retour arrière obligatoire, fenêtre ; refus d'une fenêtre dans un gel. */
export async function evaluerChangement(
  c: Client,
  x: Contexte,
  id: string,
  e: EvaluationChangement,
): Promise<EtatChangement> {
  const l = await charger(c, id);
  if (e.planRetourArriere.trim().length < PLAN_RETOUR_ARRIERE_MIN)
    throw new ErreurMetier('CHANGE_ROLLBACK_PLAN_REQUIRED', 422, 'plan de retour arrière obligatoire (EXP-06)');
  const duree = e.fenetre.fin.getTime() - e.fenetre.debut.getTime();
  if (!(duree > 0) || duree > FENETRE_MAX_MS)
    throw new ErreurMetier('CHANGE_WINDOW_INVALID', 422, 'fenêtre vide ou de plus de 7 jours');
  if (!l.urgent) {
    const g = await c.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM gels_changements WHERE debut < $2 AND fin > $1',
      [e.fenetre.debut, e.fenetre.fin],
    );
    if ((g.rows[0]?.n ?? 0) > 0) throw refuser('PERIODE_DE_GEL');
  }
  return transiter(
    c,
    x,
    l,
    'evaluer',
    {
      risque: e.risque,
      evaluation: e.evaluation,
      plan_retour_arriere: e.planRetourArriere,
      fenetre_debut: e.fenetre.debut,
      fenetre_fin: e.fenetre.fin,
    },
    { risque: e.risque },
  );
}

/** EXP-05 : ouvre l'essai en pré-production (la preuve de passage ne s'enregistre que pendant l'essai). */
export function ouvrirEssaiPreproduction(c: Client, x: Contexte, id: string): Promise<EtatChangement> {
  return charger(c, id).then((l) => transiter(c, x, l, 'ouvrir_essai', {}));
}

/** Mesures d'un essai de pré-production (infra/preproduction : états lus sur la grappe, jamais déclarés à la main). */
export interface PassagePreproduction {
  readonly grappe: string;
  readonly noeuds: number;
  readonly noeudsPrets: number;
  /** Empreintes des versions : référence de production (versions.lock, manifestes) et constat sur la pré-production. */
  readonly versionsProduction: string;
  readonly versionsPreprod: string;
  readonly etatInitial: string;
  readonly etatApresChangement: string;
  readonly etatApresRetour: string;
}

/** TST-39 : enregistre la preuve MESURÉE (changement visible, retour arrière à l'état initial) et clôt l'essai. */
export async function enregistrerPassagePreproduction(
  c: Client,
  x: Contexte,
  id: string,
  p: PassagePreproduction,
): Promise<{ preuveId: string; etat: EtatChangement }> {
  const l = await charger(c, id);
  if (l.etat !== 'ESSAI_PREPROD')
    throw new ErreurMetier('CHANGE_TRANSITION_FORBIDDEN', 409, `preuve impossible depuis ${l.etat}`);
  const r = await avecTraduction(() =>
    c.query<{ id: string }>(
      `INSERT INTO preuves_preproduction (changement_id, empreinte_changement, grappe, noeuds, noeuds_prets,
         versions_production, versions_preprod, etat_initial, etat_apres_changement, etat_apres_retour, executee_par)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [
        id,
        l.empreinte,
        p.grappe,
        p.noeuds,
        p.noeudsPrets,
        p.versionsProduction,
        p.versionsPreprod,
        p.etatInitial,
        p.etatApresChangement,
        p.etatApresRetour,
        x.auteur,
      ],
    ),
  );
  const preuveId = r.rows[0]?.id;
  if (preuveId === undefined) throw new Error('preuve non créée');
  await journaliser(c, x, `changement/${id}`, id, {
    action: 'preuve_preproduction',
    etatAvant: l.etat,
    etatApres: l.etat,
    details: { preuve: preuveId, grappe: p.grappe, empreinte: l.empreinte },
  });
  const etat = await transiter(c, x, l, 'reussir_essai', {}, { preuve: preuveId });
  return { preuveId, etat };
}

/** L'essai a échoué ou le retour arrière n'a pas retrouvé l'état initial : le changement retourne à l'évaluation. */
export function echouerEssaiPreproduction(c: Client, x: Contexte, id: string, motif: string): Promise<EtatChangement> {
  return charger(c, id).then((l) => transiter(c, x, l, 'echouer_essai', {}, { motif }));
}

/**
 * ENG-10, EXP-06 : approbation par une session humaine distincte du demandeur. Un changement qui exige deux
 * approbateurs (urgence, risque élevé ou critique) passe à APPROUVEE à la seconde approbation seulement.
 */
export async function approuverChangement(
  c: Client,
  x: Contexte,
  id: string,
): Promise<{ approbations: number; requises: number; etat: EtatChangement }> {
  const l = await charger(c, id);
  const refus = controlerApprobation(l.demandeur, x.auteur);
  if (refus === 'APPROBATEUR_NON_HUMAIN')
    throw new ErreurMetier(
      'CHANGE_APPROVER_NOT_HUMAN',
      403,
      'seule une session humaine authentifiée approuve (ENG-10)',
    );
  if (refus === 'AUTO_APPROBATION')
    throw new ErreurMetier('CHANGE_SELF_APPROVAL', 403, 'le demandeur ne peut pas approuver son changement (ENG-10)');
  if (l.etat !== 'PREPROD_REUSSIE')
    throw new ErreurMetier('CHANGE_TRANSITION_FORBIDDEN', 409, `approbation impossible depuis ${l.etat}`);
  await avecTraduction(() =>
    c.query(
      "INSERT INTO approbations_changement (changement_id, approuve_par, role_approbateur) VALUES ($1, $2, 'super_administrateur')",
      [id, x.auteur],
    ),
  );
  await journaliser(c, x, `changement/${id}`, id, {
    action: 'approbation',
    etatAvant: l.etat,
    etatApres: l.etat,
    details: { approuve_par: x.auteur },
  });
  const requises = approbationsRequises(l.urgent, l.risque);
  const n = await c.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM approbations_changement WHERE changement_id = $1',
    [id],
  );
  const approbations = n.rows[0]?.n ?? 0;
  if (approbations < requises) return { approbations, requises, etat: l.etat };
  return { approbations, requises, etat: await transiter(c, x, l, 'approuver', {}, { approbations }) };
}

/**
 * EXP-05, EXP-06 : déclenchement par un humain. Refusé sans preuve de passage liée à l'empreinte, sans approbation
 * suffisante, hors fenêtre, ou pendant un gel (sauf urgence, déjà sous approbation renforcée). Un déclenchement
 * urgent pendant un gel est tracé comme tel. N'applique rien : la production n'est modifiée que par la chaîne
 * approuvée (ENG-10).
 */
export async function declencherChangement(c: Client, x: Contexte, id: string): Promise<EtatChangement> {
  const l = await charger(c, id);
  const horloge = await c.query<{ maintenant: Date }>('SELECT now() AS maintenant');
  const preuves = await c.query<{ empreinte_changement: string }>(
    'SELECT empreinte_changement FROM preuves_preproduction WHERE changement_id = $1',
    [id],
  );
  const approbateurs = await c.query<{ approuve_par: string }>(
    'SELECT approuve_par FROM approbations_changement WHERE changement_id = $1',
    [id],
  );
  const gels = await c.query<{ debut: Date; fin: Date }>('SELECT debut, fin FROM gels_changements');
  const maintenant = horloge.rows[0]?.maintenant ?? new Date();
  const refus = controlerDeclenchement({
    urgent: l.urgent,
    risque: l.risque,
    demandeur: l.demandeur,
    empreinte: l.empreinte,
    fenetre: l.fenetre_debut !== null && l.fenetre_fin !== null ? { debut: l.fenetre_debut, fin: l.fenetre_fin } : null,
    empreintesProuvees: preuves.rows.map((p) => p.empreinte_changement),
    approbateurs: approbateurs.rows.map((a) => a.approuve_par),
    gels: gels.rows,
    declencheur: x.auteur,
    maintenant,
  });
  const [premier] = refus;
  if (premier !== undefined) {
    throw refuser(premier);
  }
  const t = maintenant.getTime();
  const pendantGel = gels.rows.some((g) => g.debut.getTime() <= t && t < g.fin.getTime());
  return transiter(
    c,
    x,
    l,
    'declencher',
    { declenche_par: x.auteur, declenche_le: maintenant },
    { urgent: l.urgent, urgent_pendant_gel: l.urgent && pendantGel },
  );
}

/** Issue de la production : terminé (APPLIQUEE) ou retour arrière (RETOURNEE), toujours par un humain. */
export async function conclureChangement(
  c: Client,
  x: Contexte,
  id: string,
  issue: 'terminer' | 'revenir',
  motif?: string,
): Promise<EtatChangement> {
  if (!estSessionHumaine(x.auteur))
    throw new ErreurMetier('CHANGE_TRIGGER_NOT_HUMAN', 403, 'seul un humain authentifié conclut (ENG-10)');
  const l = await charger(c, id);
  return transiter(c, x, l, issue, {}, motif === undefined ? {} : { motif });
}

/** Refus par un super-administrateur humain (jamais par le demandeur) ou annulation. */
export async function refuserChangement(c: Client, x: Contexte, id: string, motif: string): Promise<EtatChangement> {
  const l = await charger(c, id);
  const refus = controlerApprobation(l.demandeur, x.auteur);
  if (refus === 'APPROBATEUR_NON_HUMAIN')
    throw new ErreurMetier('CHANGE_APPROVER_NOT_HUMAN', 403, 'seule une session humaine authentifiée refuse (ENG-10)');
  if (refus === 'AUTO_APPROBATION')
    throw new ErreurMetier('CHANGE_SELF_APPROVAL', 403, 'le demandeur n’instruit pas son changement (ENG-10)');
  return transiter(c, x, l, 'refuser', {}, { motif });
}

export async function annulerChangement(c: Client, x: Contexte, id: string, motif: string): Promise<EtatChangement> {
  const l = await charger(c, id);
  return transiter(c, x, l, 'annuler', {}, { motif });
}

/** EXP-06 : déclaration d'une période de gel par une session humaine ; elle ne se lève pas, elle s'achève. */
export async function declarerGel(c: Client, x: Contexte, p: Periode, motif: string): Promise<string> {
  if (!estSessionHumaine(x.auteur))
    throw new ErreurMetier('FREEZE_DECLARER_NOT_HUMAN', 403, 'seul un humain authentifié déclare un gel (ENG-10)');
  const duree = p.fin.getTime() - p.debut.getTime();
  if (!(duree > 0) || duree > GEL_MAX_MS)
    throw new ErreurMetier('FREEZE_PERIOD_INVALID', 422, 'période de gel invalide');
  const r = await c.query<{ id: string }>(
    'INSERT INTO gels_changements (debut, fin, motif, declare_par) VALUES ($1, $2, $3, $4) RETURNING id',
    [p.debut, p.fin, motif, x.auteur],
  );
  const id = r.rows[0]?.id;
  if (id === undefined) throw new Error('gel non créé');
  await journaliser(c, x, `gel/${id}`, null, {
    action: 'gel_declare',
    details: { debut: p.debut.toISOString(), fin: p.fin.toISOString(), motif },
  });
  return id;
}

export type AnomalieJournalChangements = { readonly rang: number; readonly motif: 'chaine' | 'contenu' };

/**
 * EXP-06 : vérification indépendante du journal : rangs consécutifs, chaînage des empreintes, contenu scellé égal
 * aux colonnes. Renvoie la première anomalie, ou null.
 */
export async function verifierJournalChangements(pool: pg.Pool): Promise<AnomalieJournalChangements | null> {
  const r = await pool.query<{
    rang: string;
    id: string;
    changement_id: string | null;
    ressource: string;
    auteur: string;
    action: string;
    etat_avant: string | null;
    etat_apres: string | null;
    details: unknown;
    date_utc: string;
    contenu_scelle: string;
    empreinte_precedente: Buffer;
    empreinte: Buffer;
  }>(`SELECT rang, id, changement_id, ressource, auteur, action, etat_avant, etat_apres, details, contenu_scelle,
             empreinte_precedente, empreinte, to_char(date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date_utc
        FROM journal_changements ORDER BY rang`);
  let precedente: Buffer = Buffer.from([0]);
  let attendu = 1;
  for (const l of r.rows) {
    const rang = Number(l.rang);
    if (rang !== attendu || !l.empreinte_precedente.equals(precedente)) return { rang, motif: 'chaine' };
    const calcule = createHash('sha256')
      .update(Buffer.concat([precedente, Buffer.from(l.contenu_scelle, 'utf8')]))
      .digest();
    if (!l.empreinte.equals(calcule)) return { rang, motif: 'chaine' };
    const colonnes = {
      rang,
      id: l.id,
      changement_id: l.changement_id,
      ressource: l.ressource,
      auteur: l.auteur,
      action: l.action,
      etat_avant: l.etat_avant,
      etat_apres: l.etat_apres,
      details: l.details,
      date: l.date_utc,
    };
    const scelle = JSON.parse(l.contenu_scelle) as Record<string, unknown>;
    if (JSON.stringify(Object.entries(scelle).sort()) !== JSON.stringify(Object.entries(colonnes).sort()))
      return { rang, motif: 'contenu' };
    precedente = l.empreinte;
    attendu += 1;
  }
  return null;
}
