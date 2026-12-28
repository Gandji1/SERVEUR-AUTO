import {
  ACTIONS_REMEDIATION,
  ACTIONS_ANORMALES_SEUIL,
  DEMARRAGE_A_FROID_MS,
  DOMAINES_TOUCHES_SEUIL,
  FENETRE_DISJONCTEUR_MS,
  MACHINES,
  PAUSE_MS,
  TENTATIVES_MAX,
  appliquer,
  decisionsEchelle,
  estActionAutorisee,
  type ActionRemediation,
  type CandidatEchelle,
  type DecisionEchelle,
} from '@souverainnet/contracts';
import type pg from 'pg';
import { MASQUE, valeurSecrete } from '../donnees/secrets.js';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { journaliserActionAutomatique } from './actions-automatiques.js';
import { ErreurMetier } from './erreurs.js';

/**
 * Remédiation automatique (AUT-08, AUT-09, AUT-12, ENG-14 ; erratum E-05 ; modèle M5) et mise à l'échelle (AUT-10).
 * Garanties : liste fermée (aucune action hors liste, aucune suppression) ; au plus 3 tentatives par ressource ;
 * au plus un acteur par ressource (index unique en base) ; disjoncteur par région ; réarmement manuel ; chaque
 * action, chaque refus et chaque réarmement sont journalisés (ADM-06). Les transitions suivent la machine du
 * contrat (contracts/machines/remediation.json). L'horloge est injectée : aucune attente réelle.
 */

export type Niveau = 'critique' | 'alerte';
/** Alerte vers les astreintes (OBS-02) ; fournie par le point d'entrée. */
export type EmettreAlerte = (niveau: Niveau, message: string, champs: Record<string, unknown>) => void;

export interface CibleRemediation {
  readonly ressource: string;
  readonly region: string;
  readonly domaine: string;
}
export type Executant = (cible: CibleRemediation) => Promise<{ ok: boolean; detail?: string }>;
export type Executants = Partial<Record<ActionRemediation, Executant>>;

export interface Deps {
  readonly horloge: () => Date;
  readonly emettre: EmettreAlerte;
}

/** Durée du bail d'une action : au-delà, un autre acteur peut reprendre la ressource (l'action est « abandonnée »). */
export const BAIL_MS = 5 * 60_000;

export type CodeRefus =
  | 'ACTION_HORS_LISTE'
  | 'RESSOURCE_INCONNUE'
  | 'RESSOURCE_SAINE'
  | 'RESSOURCE_ESCALADEE'
  | 'RESSOURCE_OCCUPEE'
  | 'TENTATIVES_EPUISEES'
  | 'DISJONCTEUR_OUVERT'
  | 'DEMARRAGE_A_FROID';

export type ResultatRemediation =
  | { readonly statut: 'refusee'; readonly code: CodeRefus }
  | {
      readonly statut: 'reussie' | 'echec' | 'abandonnee';
      readonly actionId: string;
      readonly tentative: number;
      readonly etat: string;
    };

/** ADM-12 : le détail d'un exécutant n'est journalisé que s'il ne ressemble pas à un secret. */
const detailSur = (d: string | undefined): string | null =>
  d === undefined ? null : valeurSecrete(d) ? MASQUE : d.slice(0, 200);
const MOTIF_PAR_DEFAUT = 'panne signalée par la supervision (AUT-08)';
const motifAction = (m: string | undefined): string =>
  m === undefined || m.trim() === '' ? MOTIF_PAR_DEFAUT : m.slice(0, 500);
const plus = (d: Date, ms: number): Date => new Date(d.getTime() + ms);
const moins = (d: Date, ms: number): Date => new Date(d.getTime() - ms);

interface LigneRessource {
  ressource: string;
  region: string;
  domaine: string;
  etat: string;
  tentatives: number;
  pause_jusqua: Date | null;
}

async function verrouillerRessource(c: Client, ressource: string): Promise<LigneRessource | undefined> {
  const r = await c.query<LigneRessource>(
    'SELECT ressource, region, domaine, etat, tentatives, pause_jusqua FROM remediation_ressources WHERE ressource = $1 FOR UPDATE',
    [ressource],
  );
  return r.rows[0];
}

async function refuser(
  c: Client,
  d: { ressource: string; action: string; acteur: string },
  code: CodeRefus,
  maintenant: Date,
): Promise<{ statut: 'refusee'; code: CodeRefus }> {
  await c.query(
    'INSERT INTO remediation_refus (ressource, action, acteur, code, refuse_le) VALUES ($1, $2, $3, $4, $5)',
    [d.ressource, d.action.slice(0, 200), d.acteur, code, maintenant],
  );
  await auditer(c, {
    auteur: d.acteur,
    action: 'remediation.refusee',
    ressource: d.ressource,
    apres: { action: d.action.slice(0, 200), code },
  });
  return { statut: 'refusee', code };
}

/** Machine M5 : applique l'événement ou lève (un défaut de code, jamais une entrée utilisateur). */
function suivant(etat: string, evenement: string): string {
  const r = appliquer(MACHINES.remediation, etat, evenement);
  if (!r.ok) throw new Error(r.detail);
  return r.etat;
}

async function ligneDisjoncteur(
  c: Client,
  region: string,
): Promise<{
  etat: 'FERME' | 'OUVERT';
  rearme_le: Date | null;
  froid_jusqua: Date | null;
}> {
  await c.query('INSERT INTO remediation_disjoncteur (region) VALUES ($1) ON CONFLICT DO NOTHING', [region]);
  const r = await c.query<{ etat: 'FERME' | 'OUVERT'; rearme_le: Date | null; froid_jusqua: Date | null }>(
    'SELECT etat, rearme_le, froid_jusqua FROM remediation_disjoncteur WHERE region = $1 FOR UPDATE',
    [region],
  );
  return r.rows[0] as NonNullable<(typeof r.rows)[0]>;
}

interface Alerte {
  readonly niveau: Niveau;
  readonly message: string;
  readonly champs: Record<string, unknown>;
}

/**
 * E-05 : évalue le disjoncteur de la région, l'ouvre si besoin (et journalise). Inactif en démarrage à froid
 * (60 min après le retour de l'énergie). Déclenchement : au moins deux domaines touchés en 10 min, ou plus de 10
 * actions en 10 min sur des ressources hors des domaines en panne. Seules les pannes postérieures au dernier
 * réarmement comptent. Rend vrai si le disjoncteur est ouvert après l'évaluation.
 */
async function evaluerDisjoncteur(
  c: Client,
  region: string,
  maintenant: Date,
  alertes: Alerte[],
  candidat?: string,
): Promise<boolean> {
  const l = await ligneDisjoncteur(c, region);
  if (l.etat === 'OUVERT') return true;
  if (l.froid_jusqua !== null && l.froid_jusqua > maintenant) return false;
  const fenetre = moins(maintenant, FENETRE_DISJONCTEUR_MS);
  const depuis = l.rearme_le !== null && l.rearme_le > fenetre ? l.rearme_le : fenetre;
  const dom = await c.query<{ n: string }>(
    'SELECT count(DISTINCT domaine) AS n FROM remediation_pannes WHERE region = $1 AND signalee_le > $2',
    [region, depuis],
  );
  const domaines = Number(dom.rows[0]?.n ?? 0);
  const rythme = await c.query<{ n: string }>(
    `SELECT count(*) AS n FROM remediation_actions a
      WHERE a.region = $1 AND a.famille = 'remediation' AND a.action <> 'cordonner_noeud' AND a.debut > $2
        AND a.domaine NOT IN (SELECT p.domaine FROM remediation_pannes p
                               WHERE p.region = $1 AND p.domaine_en_panne AND p.signalee_le > $2)`,
    [region, depuis],
  );
  let hors = Number(rythme.rows[0]?.n ?? 0);
  if (candidat !== undefined) {
    // L'action demandée compte aussi, sauf si son domaine est lui-même en panne.
    const enPanne = await c.query(
      'SELECT 1 FROM remediation_pannes WHERE region = $1 AND domaine = $2 AND domaine_en_panne AND signalee_le > $3 LIMIT 1',
      [region, candidat, depuis],
    );
    if (enPanne.rowCount === 0) hors += 1;
  }
  let motif: string | null = null;
  if (domaines >= DOMAINES_TOUCHES_SEUIL) motif = `${String(domaines)} domaines de panne touchés en 10 min`;
  else if (hors > ACTIONS_ANORMALES_SEUIL) motif = `${String(hors)} actions en 10 min hors des domaines en panne`;
  if (motif === null) return false;
  await c.query("UPDATE remediation_disjoncteur SET etat = 'OUVERT', ouvert_le = $2, motif = $3 WHERE region = $1", [
    region,
    maintenant,
    motif,
  ]);
  await auditer(c, {
    auteur: 'remediation',
    action: 'remediation.disjoncteur_ouvert',
    ressource: `region/${region}`,
    apres: { motif, domaines, actionsHorsDomaines: hors },
  });
  alertes.push({
    niveau: 'critique',
    message: `Disjoncteur de remédiation ouvert en ${region} : actions automatiques gelées (AUT-09, OBS-02)`,
    champs: { region, motif },
  });
  return true;
}

const emettreTout = (d: Deps, alertes: readonly Alerte[]): void => {
  for (const a of alertes) d.emettre(a.niveau, a.message, a.champs);
};

/**
 * Une ressource tombe en panne (signal de la supervision). `domaineEnPanne` : le domaine entier est perdu (nœud
 * arrêté), à distinguer d'une panne isolée. Peut ouvrir le disjoncteur (deux domaines touchés).
 */
export async function signalerPanne(
  pool: pg.Pool,
  p: CibleRemediation & { readonly domaineEnPanne?: boolean; readonly acteur?: string },
  d: Deps,
): Promise<{ etat: string; disjoncteurOuvert: boolean }> {
  const maintenant = d.horloge();
  const alertes: Alerte[] = [];
  const r = await transaction(pool, async (c) => {
    alertes.length = 0;
    await c.query(
      'INSERT INTO remediation_ressources (ressource, region, domaine) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [p.ressource, p.region, p.domaine],
    );
    const l = (await verrouillerRessource(c, p.ressource)) as LigneRessource;
    let etat = l.etat;
    if (l.etat === 'SAINE') {
      etat = suivant(l.etat, 'signaler_panne');
      await c.query('UPDATE remediation_ressources SET etat = $2, maj_le = $3 WHERE ressource = $1', [
        p.ressource,
        etat,
        maintenant,
      ]);
      await c.query(
        'INSERT INTO remediation_pannes (region, domaine, ressource, domaine_en_panne, signalee_le) VALUES ($1, $2, $3, $4, $5)',
        [l.region, l.domaine, p.ressource, p.domaineEnPanne === true, maintenant],
      );
    }
    const ouvert = await evaluerDisjoncteur(c, l.region, maintenant, alertes);
    return { etat, disjoncteurOuvert: ouvert };
  });
  emettreTout(d, alertes);
  return r;
}

/** Remet en panne ou escalade une action abandonnée (bail expiré) : la tentative reste comptée. */
async function escalader(
  c: Client,
  l: LigneRessource,
  maintenant: Date,
  alertes: Alerte[],
  auteur: string,
): Promise<void> {
  const vers = suivant('EN_REPARATION', 'epuiser');
  await c.query('UPDATE remediation_ressources SET etat = $2, pause_jusqua = $3, maj_le = $4 WHERE ressource = $1', [
    l.ressource,
    vers,
    plus(maintenant, PAUSE_MS),
    maintenant,
  ]);
  await auditer(c, {
    auteur,
    action: 'remediation.escaladee',
    ressource: l.ressource,
    apres: { tentatives: l.tentatives, pauseJusqua: plus(maintenant, PAUSE_MS).toISOString() },
  });
  alertes.push({
    niveau: 'alerte',
    message: `Ressource ${l.ressource} : ${String(TENTATIVES_MAX)} tentatives épuisées, escalade à un humain (AUT-09, OBS-01)`,
    champs: { ressource: l.ressource, region: l.region },
  });
}

/**
 * AUT-08, AUT-09, AUT-12 : exécute UNE action de la liste fermée sur une ressource en panne. Refuse (et journalise
 * le refus) : action hors liste, ressource saine/inconnue/escaladée, deuxième acteur, tentative au-delà de 3,
 * disjoncteur ouvert, action autre qu'une relance en démarrage à froid.
 */
export async function remedier(
  pool: pg.Pool,
  demande: {
    readonly ressource: string;
    readonly action: string;
    readonly acteur: string;
    /** AUT-12 : la règle ou l'alerte qui déclenche l'action (500 caractères au plus) ; à défaut, la panne signalée. */
    readonly motif?: string;
  },
  executants: Executants,
  deps: Deps,
): Promise<ResultatRemediation> {
  const alertes: Alerte[] = [];
  const debut = await transaction(pool, async (c) => {
    alertes.length = 0;
    const maintenant = deps.horloge();
    // E-05 / ENG-14 : toute autre action exige un humain.
    if (!estActionAutorisee(demande.action)) return refuser(c, demande, 'ACTION_HORS_LISTE', maintenant);
    const def = ACTIONS_REMEDIATION[demande.action];
    let l = await verrouillerRessource(c, demande.ressource);
    if (!l) return refuser(c, demande, 'RESSOURCE_INCONNUE', maintenant);
    if (l.etat === 'ESCALADEE') return refuser(c, demande, 'RESSOURCE_ESCALADEE', maintenant);
    if (l.etat === 'SAINE') return refuser(c, demande, 'RESSOURCE_SAINE', maintenant);
    // Un seul acteur par ressource : une action en cours dont le bail court encore interdit toute autre prise.
    await c.query(
      `UPDATE remediation_actions SET resultat = 'abandonnee', fin = $2, motif = 'bail expiré'
        WHERE ressource = $1 AND resultat = 'en_cours' AND bail_jusqua < $2`,
      [demande.ressource, maintenant],
    );
    if (l.etat === 'EN_REPARATION') {
      const encours = await c.query('SELECT 1 FROM remediation_actions WHERE ressource = $1 AND resultat = $2', [
        demande.ressource,
        'en_cours',
      ]);
      if (encours.rowCount !== 0) return refuser(c, demande, 'RESSOURCE_OCCUPEE', maintenant);
      // Action abandonnée : retour en panne, ou escalade si les tentatives sont épuisées.
      if (l.tentatives >= TENTATIVES_MAX) {
        await escalader(c, l, maintenant, alertes, demande.acteur);
        return refuser(c, demande, 'TENTATIVES_EPUISEES', maintenant);
      }
      await c.query('UPDATE remediation_ressources SET etat = $2, maj_le = $3 WHERE ressource = $1', [
        demande.ressource,
        suivant('EN_REPARATION', 'echouer'),
        maintenant,
      ]);
      l = { ...l, etat: 'EN_PANNE' };
    }
    if (l.tentatives >= TENTATIVES_MAX) return refuser(c, demande, 'TENTATIVES_EPUISEES', maintenant);
    const dj = await ligneDisjoncteur(c, l.region);
    const froid = dj.froid_jusqua !== null && dj.froid_jusqua > maintenant;
    if (froid && !def.relance) return refuser(c, demande, 'DEMARRAGE_A_FROID', maintenant);
    if (!froid && !def.jamaisGelee && (await evaluerDisjoncteur(c, l.region, maintenant, alertes, l.domaine)))
      return refuser(c, demande, 'DISJONCTEUR_OUVERT', maintenant);
    const tentative = l.tentatives + 1;
    const ins = await c.query<{ id: string }>(
      `INSERT INTO remediation_actions (famille, ressource, region, domaine, action, tentative, acteur, resultat, debut, bail_jusqua)
       VALUES ('remediation', $1, $2, $3, $4, $5, $6, 'en_cours', $7, $8)
       ON CONFLICT (ressource) WHERE resultat = 'en_cours' DO NOTHING RETURNING id`,
      [
        demande.ressource,
        l.region,
        l.domaine,
        demande.action,
        tentative,
        demande.acteur,
        maintenant,
        plus(maintenant, BAIL_MS),
      ],
    );
    const id = ins.rows[0]?.id;
    if (id === undefined) return refuser(c, demande, 'RESSOURCE_OCCUPEE', maintenant);
    await c.query('UPDATE remediation_ressources SET etat = $2, tentatives = $3, maj_le = $4 WHERE ressource = $1', [
      demande.ressource,
      suivant(l.etat, 'prendre'),
      tentative,
      maintenant,
    ]);
    await auditer(c, {
      auteur: demande.acteur,
      action: 'remediation.demarree',
      ressource: demande.ressource,
      apres: { action: demande.action, tentative, actionId: id },
    });
    return {
      statut: 'demarree' as const,
      id,
      tentative,
      cible: { ressource: demande.ressource, region: l.region, domaine: l.domaine },
    };
  });
  emettreTout(deps, alertes);
  if (debut.statut === 'refusee') return debut;

  const executant = executants[demande.action as ActionRemediation];
  let issue: { ok: boolean; detail?: string };
  try {
    issue = executant ? await executant(debut.cible) : { ok: false, detail: 'exécutant absent' };
  } catch (e) {
    issue = { ok: false, detail: e instanceof Error ? e.message.slice(0, 200) : 'exception' };
  }

  const alertesFin: Alerte[] = [];
  const fin = await transaction(pool, async (c) => {
    alertesFin.length = 0;
    const maintenant = deps.horloge();
    const l = (await verrouillerRessource(c, demande.ressource)) as LigneRessource;
    const a = await c.query<{ resultat: string }>('SELECT resultat FROM remediation_actions WHERE id = $1 FOR UPDATE', [
      debut.id,
    ]);
    if (a.rows[0]?.resultat !== 'en_cours')
      return { statut: 'abandonnee' as const, actionId: debut.id, tentative: debut.tentative, etat: l.etat };
    const ok = issue.ok;
    await c.query('UPDATE remediation_actions SET resultat = $2, fin = $3, motif = $4 WHERE id = $1', [
      debut.id,
      ok ? 'reussie' : 'echec',
      maintenant,
      detailSur(issue.detail),
    ]);
    let etat: string;
    if (ok) {
      etat = suivant(l.etat, 'reussir');
      await c.query(
        'UPDATE remediation_ressources SET etat = $2, tentatives = 0, pause_jusqua = NULL, maj_le = $3 WHERE ressource = $1',
        [demande.ressource, etat, maintenant],
      );
    } else if (l.tentatives >= TENTATIVES_MAX) {
      await escalader(c, l, maintenant, alertesFin, demande.acteur);
      etat = 'ESCALADEE';
    } else {
      etat = suivant(l.etat, 'echouer');
      await c.query('UPDATE remediation_ressources SET etat = $2, maj_le = $3 WHERE ressource = $1', [
        demande.ressource,
        etat,
        maintenant,
      ]);
    }
    await auditer(c, {
      auteur: demande.acteur,
      action: 'remediation.terminee',
      ressource: demande.ressource,
      apres: {
        action: demande.action,
        tentative: debut.tentative,
        resultat: ok ? 'reussie' : 'echec',
        actionId: debut.id,
      },
    });
    // AUT-12, OBS-12 : chaque action exécutée est aussi une action AUTOMATIQUE du journal (vue supervision_actions).
    await journaliserActionAutomatique(c, {
      composant: 'remediation',
      verbe: demande.action,
      ressource: demande.ressource,
      motif: motifAction(demande.motif),
      resultat: ok ? 'reussie' : 'echec',
      tentative: debut.tentative,
      apres: { actionId: debut.id, acteur: demande.acteur },
    });
    return {
      statut: ok ? ('reussie' as const) : ('echec' as const),
      actionId: debut.id,
      tentative: debut.tentative,
      etat,
    };
  });
  emettreTout(deps, alertesFin);
  return fin;
}

/** E-05 pt 6 : réarmement MANUEL du disjoncteur, par un opérateur, journalisé. */
export async function rearmerDisjoncteur(pool: pg.Pool, region: string, operateur: string, d: Deps): Promise<void> {
  const maintenant = d.horloge();
  await transaction(pool, async (c) => {
    const l = await ligneDisjoncteur(c, region);
    if (l.etat !== 'OUVERT') throw new ErreurMetier('DISJONCTEUR_FERME', 409, 'le disjoncteur n’est pas ouvert');
    await c.query(
      "UPDATE remediation_disjoncteur SET etat = 'FERME', ouvert_le = NULL, rearme_le = $2, rearme_par = $3 WHERE region = $1",
      [region, maintenant, operateur],
    );
    await auditer(c, { auteur: operateur, action: 'remediation.disjoncteur_rearme', ressource: `region/${region}` });
  });
}

/** Une ressource escaladée ne revient dans la boucle que par un opérateur, et une fois la pause de 10 min écoulée. */
export async function rearmerRessource(pool: pg.Pool, ressource: string, operateur: string, d: Deps): Promise<void> {
  const maintenant = d.horloge();
  await transaction(pool, async (c) => {
    const l = await verrouillerRessource(c, ressource);
    if (!l) throw new ErreurMetier('RESSOURCE_INCONNUE', 404, 'ressource inconnue');
    if (l.etat !== 'ESCALADEE') throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, 'la ressource n’est pas escaladée');
    if (l.pause_jusqua !== null && l.pause_jusqua > maintenant)
      throw new ErreurMetier('PAUSE_EN_COURS', 409, 'la pause de 10 min n’est pas écoulée');
    await c.query(
      'UPDATE remediation_ressources SET etat = $2, tentatives = 0, pause_jusqua = NULL, maj_le = $3 WHERE ressource = $1',
      [ressource, suivant(l.etat, 'rearmer'), maintenant],
    );
    await auditer(c, { auteur: operateur, action: 'remediation.ressource_rearmee', ressource });
  });
}

/** E-05 pt 4 : le retour de l'énergie au-dessus du seuil d'INF-10 ouvre 60 min de régime de démarrage à froid. */
export async function signalerRetourEnergie(pool: pg.Pool, region: string, auteur: string, d: Deps): Promise<Date> {
  const maintenant = d.horloge();
  const jusqua = plus(maintenant, DEMARRAGE_A_FROID_MS);
  await transaction(pool, async (c) => {
    await ligneDisjoncteur(c, region);
    await c.query('UPDATE remediation_disjoncteur SET froid_jusqua = $2 WHERE region = $1', [region, jusqua]);
    await auditer(c, {
      auteur,
      action: 'remediation.demarrage_a_froid',
      ressource: `region/${region}`,
      apres: { jusqua: jusqua.toISOString() },
    });
  });
  return jusqua;
}

/** §11.2 / AUT-12 : les actions automatiques, de la plus récente à la plus ancienne (panneau, GET /remediations). */
export async function listerActions(
  pool: pg.Pool,
  filtre: { readonly region?: string; readonly limite?: number } = {},
): Promise<
  {
    id: string;
    famille: string;
    ressource: string;
    action: string;
    tentative: number;
    resultat: string;
    acteur: string;
    debut: string;
  }[]
> {
  const r = await pool.query<{
    id: string;
    famille: string;
    ressource: string;
    action: string;
    tentative: number;
    resultat: string;
    acteur: string;
    debut: Date;
  }>(
    `SELECT id, famille, ressource, action, tentative, resultat, acteur, debut FROM remediation_actions
      WHERE ($1::text IS NULL OR region = $1) ORDER BY debut DESC, id DESC LIMIT $2`,
    [filtre.region ?? null, Math.min(Math.max(filtre.limite ?? 100, 1), 500)],
  );
  return r.rows.map((l) => ({ ...l, debut: l.debut.toISOString() }));
}

/** Exposition Prometheus pour la règle RemediationDisjoncteurDeclenche (infra/supervision) : 1 = ouvert. */
export async function metriquesDisjoncteur(pool: pg.Pool): Promise<string> {
  const r = await pool.query<{ region: string; etat: string }>(
    'SELECT region, etat FROM remediation_disjoncteur ORDER BY region',
  );
  const lignes = r.rows.map(
    (l) =>
      `remediation_disjoncteur_ouvert{ressource="${l.region.replace(/[\\"\n]/g, '_')}"} ${l.etat === 'OUVERT' ? '1' : '0'}`,
  );
  return `# TYPE remediation_disjoncteur_ouvert gauge\n${lignes.join('\n')}${lignes.length > 0 ? '\n' : ''}`;
}

export interface ResultatEchelle extends DecisionEchelle {
  readonly applique: boolean;
  readonly refus?: 'RESSOURCE_OCCUPEE' | 'DISJONCTEUR_OUVERT' | 'ECHEC';
}

/**
 * AUT-10 : mise à l'échelle bornée (quota, capacité restante après perte du plus grand domaine, CLU-17, classes
 * supérieures d'abord). Gelée par le disjoncteur (AUT-09), un seul acteur par application, journalisée (AUT-12).
 */
export async function mettreAEchelle(
  pool: pg.Pool,
  entree: {
    readonly region: string;
    readonly acteur: string;
    readonly candidats: readonly CandidatEchelle[];
    readonly restante: { readonly memoireOctets: number; readonly cpuMillicoeurs: number };
  },
  appliquerInstances: (id: string, instances: number) => Promise<void>,
  d: Deps,
): Promise<ResultatEchelle[]> {
  const alertes: Alerte[] = [];
  const gele = await transaction(pool, async (c) => {
    alertes.length = 0;
    return evaluerDisjoncteur(c, entree.region, d.horloge(), alertes);
  });
  emettreTout(d, alertes);
  const decisions = decisionsEchelle(entree.candidats, entree.restante);
  const sortie: ResultatEchelle[] = [];
  for (const dec of decisions) {
    if (dec.vers === dec.de) {
      sortie.push({ ...dec, applique: false });
      continue;
    }
    if (gele) {
      sortie.push({ ...dec, applique: false, refus: 'DISJONCTEUR_OUVERT' });
      continue;
    }
    const ressource = `application/${dec.id}`;
    const debut = await transaction(pool, async (c) => {
      const maintenant = d.horloge();
      await c.query(
        `UPDATE remediation_actions SET resultat = 'abandonnee', fin = $2, motif = 'bail expiré'
          WHERE ressource = $1 AND resultat = 'en_cours' AND bail_jusqua < $2`,
        [ressource, maintenant],
      );
      const r = await c.query<{ id: string }>(
        `INSERT INTO remediation_actions (famille, ressource, region, domaine, action, tentative, acteur, resultat, debut, bail_jusqua)
         VALUES ('echelle', $1, $2, 'application', $3, 0, $4, 'en_cours', $5, $6)
         ON CONFLICT (ressource) WHERE resultat = 'en_cours' DO NOTHING RETURNING id`,
        [
          ressource,
          entree.region,
          `instances:${String(dec.de)}->${String(dec.vers)}`,
          entree.acteur,
          maintenant,
          plus(maintenant, BAIL_MS),
        ],
      );
      return r.rows[0]?.id;
    });
    if (debut === undefined) {
      sortie.push({ ...dec, applique: false, refus: 'RESSOURCE_OCCUPEE' });
      continue;
    }
    let ok = true;
    try {
      await appliquerInstances(dec.id, dec.vers);
    } catch {
      ok = false;
    }
    await transaction(pool, async (c) => {
      await c.query("UPDATE remediation_actions SET resultat = $2, fin = $3 WHERE id = $1 AND resultat = 'en_cours'", [
        debut,
        ok ? 'reussie' : 'echec',
        d.horloge(),
      ]);
      await auditer(c, {
        auteur: entree.acteur,
        action: ok ? 'echelle.appliquee' : 'echelle.echec',
        ressource,
        apres: { de: dec.de, vers: dec.vers, motif: dec.motif, actionId: debut },
      });
      await journaliserActionAutomatique(c, {
        composant: 'remediation',
        verbe: 'mettre_a_echelle',
        ressource,
        motif: `mise à l’échelle (AUT-10) : ${dec.motif}`,
        resultat: ok ? 'reussie' : 'echec',
        apres: { de: dec.de, vers: dec.vers, actionId: debut, acteur: entree.acteur },
      });
    });
    sortie.push(ok ? { ...dec, applique: true } : { ...dec, applique: false, refus: 'ECHEC' });
  }
  return sortie;
}

/**
 * AUT-11 : le remplacement préventif d'un composant usé (INF-15) ouvre un ticket de maintenance avec la date
 * limite, la pièce de rechange (INF-04) et la procédure. Idempotent par composant et date limite (INV-07).
 */
export async function ouvrirTicketPreventif(
  pool: pg.Pool,
  t: {
    readonly composant: string;
    readonly cause: string;
    readonly dateLimite: Date;
    readonly pieceRechange: string;
    readonly procedure: string;
    readonly auteur: string;
  },
  d: Deps,
): Promise<{ cree: boolean }> {
  if (
    t.composant === '' ||
    t.pieceRechange === '' ||
    !t.procedure.startsWith('docs/') ||
    Number.isNaN(t.dateLimite.getTime())
  )
    throw new ErreurMetier(
      'TICKET_INCOMPLET',
      422,
      'composant, pièce de rechange, procédure et date limite sont exigés',
    );
  const maintenant = d.horloge();
  return transaction(pool, async (c) => {
    const r = await c.query(
      `INSERT INTO tickets_maintenance (composant, cause, date_limite, piece_rechange, procedure, ouvert_le)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (composant, date_limite) DO NOTHING`,
      [t.composant, t.cause, t.dateLimite, t.pieceRechange, t.procedure, maintenant],
    );
    const cree = r.rowCount === 1;
    if (cree)
      await auditer(c, {
        auteur: t.auteur,
        action: 'maintenance.ticket_preventif',
        ressource: `composant/${t.composant}`,
        apres: { dateLimite: t.dateLimite.toISOString(), pieceRechange: t.pieceRechange, procedure: t.procedure },
      });
    return { cree };
  });
}
