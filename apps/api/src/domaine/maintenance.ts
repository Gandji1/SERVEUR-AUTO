import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';
import { transitionner } from './taches.js';

/**
 * Back-office de maintenance : tableau consolidé, fenêtres de maintenance, relance de tâches et reprise des files.
 * Chaque donnée vient d'une table réelle ; rien n'est inventé. Toute opération : droit (route), confirmation explicite et
 * motif, journal d'audit scellé (ADM-06), idempotence (Idempotency-Key, route).
 *
 * Valeurs sans source dans le TDR (décision MOA, docs/suivi/coordination.md) : seuil « tâche bloquée » (15 min), horizon
 * d'alerte des certificats (60 jours), durée maximale d'une fenêtre (7 jours, comme un changement), pause entre deux
 * redémarrages d'un même service (120 s).
 */
export const SEUIL_TACHE_BLOQUEE_MIN = 15;
export const HORIZON_CERTIFICATS_JOURS = 60;
export const REPRISE_MAX_PAR_APPEL = 50;
export const PAUSE_REDEMARRAGE_S = 120;

const NOM_SITE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Confirmation explicite exigée de TOUTE opération de maintenance (la console la demande avant d'envoyer). */
export interface Confirmation {
  readonly confirmer: boolean;
  readonly motif: string;
}
export function exigerConfirmation(c: Partial<Confirmation> | undefined): string {
  if (c?.confirmer !== true)
    throw new ErreurMetier(
      'MAINTENANCE_CONFIRMATION_REQUIRED',
      422,
      'confirmation explicite requise (confirmer: true)',
    );
  const motif = (c.motif ?? '').trim();
  if (motif.length < 3) throw new ErreurMetier('VALIDATION_FAILED', 422, 'motif obligatoire (3 caractères au moins)');
  return motif;
}

// ---------------------------------------------------------------------------------------------------------------
// Fenêtres de maintenance
// ---------------------------------------------------------------------------------------------------------------

export type EtatFenetre = 'PLANIFIEE' | 'EN_COURS' | 'TERMINEE' | 'ANNULEE';

export interface VueFenetre {
  readonly id: string;
  readonly titre: string;
  readonly motif: string;
  readonly debut: Date;
  readonly fin: Date;
  readonly pageMaintenance: boolean;
  readonly suspendreAlertes: boolean;
  readonly sites: readonly string[];
  readonly creePar: string;
  readonly creeLe: Date;
  readonly annuleeLe: Date | null;
  readonly annuleePar: string | null;
  readonly motifAnnulation: string | null;
  readonly etat: EtatFenetre;
}

interface LigneFenetre {
  id: string;
  titre: string;
  motif: string;
  debut: Date;
  fin: Date;
  page_maintenance: boolean;
  suspendre_alertes: boolean;
  sites: string[];
  cree_par: string;
  cree_le: Date;
  annulee_le: Date | null;
  annulee_par: string | null;
  motif_annulation: string | null;
  etat: EtatFenetre;
}

/** L'état se calcule à l'horloge de la base (une seule horloge pour la passerelle, les alertes et l'écran). */
const COLONNES_FENETRE = `id, titre, motif, debut, fin, page_maintenance, suspendre_alertes, sites, cree_par, cree_le,
  annulee_le, annulee_par, motif_annulation,
  CASE WHEN annulee_le IS NOT NULL THEN 'ANNULEE' WHEN now() < debut THEN 'PLANIFIEE'
       WHEN now() < fin THEN 'EN_COURS' ELSE 'TERMINEE' END AS etat`;

const enVue = (l: LigneFenetre): VueFenetre => ({
  id: l.id,
  titre: l.titre,
  motif: l.motif,
  debut: l.debut,
  fin: l.fin,
  pageMaintenance: l.page_maintenance,
  suspendreAlertes: l.suspendre_alertes,
  sites: l.sites,
  creePar: l.cree_par,
  creeLe: l.cree_le,
  annuleeLe: l.annulee_le,
  annuleePar: l.annulee_par,
  motifAnnulation: l.motif_annulation,
  etat: l.etat,
});

export interface DemandeFenetre {
  readonly titre: string;
  readonly motif: string;
  readonly debut: Date;
  readonly fin: Date;
  readonly pageMaintenance: boolean;
  readonly suspendreAlertes: boolean;
  readonly sites?: readonly string[];
}

export async function planifierFenetre(c: Client, x: Contexte, d: DemandeFenetre): Promise<VueFenetre> {
  const erreurs: { chemin: string; code: string; message?: string }[] = [];
  if (!d.pageMaintenance && !d.suspendreAlertes) erreurs.push({ chemin: 'effets', code: 'EMPTY' });
  for (const s of d.sites ?? []) if (!NOM_SITE.test(s)) erreurs.push({ chemin: 'sites', code: 'INVALID_NAME' });
  if ((d.sites ?? []).length > 0 && !d.pageMaintenance) erreurs.push({ chemin: 'sites', code: 'SITES_WITHOUT_PAGE' });
  if (!(d.fin.getTime() > d.debut.getTime())) erreurs.push({ chemin: 'fin', code: 'BEFORE_START' });
  if (d.fin.getTime() - d.debut.getTime() > 7 * 86_400_000) erreurs.push({ chemin: 'fin', code: 'TOO_LONG' });
  if (erreurs.length > 0) throw new ErreurMetier('VALIDATION_FAILED', 422, 'fenêtre de maintenance invalide', erreurs);
  const passe = await c.query<{ passe: boolean }>('SELECT $1::timestamptz <= now() AS passe', [d.fin]);
  if (passe.rows[0]?.passe === true)
    throw new ErreurMetier('MAINTENANCE_WINDOW_PAST', 422, 'la fenêtre est déjà terminée');
  const r = await c.query<LigneFenetre>(
    `INSERT INTO fenetres_maintenance (titre, motif, debut, fin, page_maintenance, suspendre_alertes, sites, cree_par)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${COLONNES_FENETRE}`,
    [d.titre.trim(), d.motif.trim(), d.debut, d.fin, d.pageMaintenance, d.suspendreAlertes, d.sites ?? [], x.auteur],
  );
  const v = enVue(r.rows[0] as LigneFenetre);
  await auditer(c, {
    auteur: x.auteur,
    action: 'maintenance.fenetre_planifiee',
    ressource: `fenetre-maintenance/${v.id}`,
    apres: {
      debut: v.debut.toISOString(),
      fin: v.fin.toISOString(),
      pageMaintenance: v.pageMaintenance,
      suspendreAlertes: v.suspendreAlertes,
      sites: v.sites,
    },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return v;
}

export async function annulerFenetre(c: Client, x: Contexte, id: string, motif: string): Promise<VueFenetre> {
  const r = await c.query<LigneFenetre>(
    `SELECT ${COLONNES_FENETRE} FROM fenetres_maintenance WHERE id = $1 FOR UPDATE`,
    [id],
  );
  const l = r.rows[0];
  if (l === undefined) throw new ErreurMetier('MAINTENANCE_WINDOW_NOT_FOUND', 404, 'fenêtre introuvable');
  if (l.etat === 'ANNULEE' || l.etat === 'TERMINEE')
    throw new ErreurMetier(
      'MAINTENANCE_WINDOW_CLOSED',
      409,
      `fenêtre déjà ${l.etat === 'ANNULEE' ? 'annulée' : 'terminée'}`,
    );
  await c.query(
    'UPDATE fenetres_maintenance SET annulee_le = now(), annulee_par = $2, motif_annulation = $3 WHERE id = $1',
    [id, x.auteur, motif],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'maintenance.fenetre_annulee',
    ressource: `fenetre-maintenance/${id}`,
    apres: { etatAvant: l.etat },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  const n = await c.query<LigneFenetre>(`SELECT ${COLONNES_FENETRE} FROM fenetres_maintenance WHERE id = $1`, [id]);
  return enVue(n.rows[0] as LigneFenetre);
}

export async function listerFenetres(
  db: Pick<pg.Pool, 'query'>,
  filtre: { etat?: EtatFenetre; limite?: number } = {},
): Promise<VueFenetre[]> {
  const r = await db.query<LigneFenetre>(
    `SELECT * FROM (SELECT ${COLONNES_FENETRE} FROM fenetres_maintenance) f
      WHERE ($1::text IS NULL OR f.etat = $1) ORDER BY f.debut DESC, f.id DESC LIMIT $2`,
    [filtre.etat ?? null, filtre.limite ?? 100],
  );
  return r.rows.map(enVue);
}

/** Vrai si une fenêtre non annulée en cours demande de suspendre les alertes bruyantes (région locale). */
export async function alertesSuspendues(db: Pick<pg.Pool, 'query'>): Promise<boolean> {
  const r = await db.query<{ oui: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM fenetres_maintenance
                     WHERE suspendre_alertes AND annulee_le IS NULL AND debut <= now() AND now() < fin
                       AND region = region_locale()) AS oui`,
  );
  return r.rows[0]?.oui === true;
}

/**
 * Filtre d'alertes : pendant une fenêtre qui suspend les alertes, le niveau « alerte » n'est PAS envoyé aux astreintes
 * (il reste dans le journal local et est compté) ; le niveau « erreur » passe toujours. L'état est relu au plus toutes
 * les `ttlMs` ; en cas de lecture impossible, tout passe (échec ouvert : une alerte n'est jamais perdue par panne).
 */
export function filtreAlertesMaintenance<
  F extends (niveau: 'info' | 'alerte' | 'erreur', m: string, c?: Record<string, unknown>) => void,
>(
  pool: Pick<pg.Pool, 'query'>,
  envoyer: F,
  o: { ttlMs?: number; horloge?: () => number; retenue?: (m: string) => void } = {},
): F {
  const ttl = o.ttlMs ?? 5000;
  const horloge = o.horloge ?? Date.now;
  let suspendu = false;
  let lueLe = Number.NEGATIVE_INFINITY;
  let enCours: Promise<void> | undefined;
  const rafraichir = (): void => {
    enCours ??= alertesSuspendues(pool)
      .then((s) => {
        suspendu = s;
        lueLe = horloge();
      })
      .catch(() => {
        suspendu = false;
      })
      .finally(() => {
        enCours = undefined;
      });
  };
  rafraichir();
  const filtre = (niveau: 'info' | 'alerte' | 'erreur', m: string, c?: Record<string, unknown>): void => {
    if (horloge() - lueLe > ttl) rafraichir();
    if (niveau === 'alerte' && suspendu) {
      o.retenue?.(m);
      return;
    }
    envoyer(niveau, m, c);
  };
  return filtre as F;
}

// ---------------------------------------------------------------------------------------------------------------
// Tâches bloquées et files
// ---------------------------------------------------------------------------------------------------------------

export async function relancerTache(c: Client, x: Contexte, id: string, motif: string): Promise<string> {
  const t = await c.query<{ etat: string; type: string }>('SELECT etat, type FROM taches WHERE id = $1 FOR UPDATE', [
    id,
  ]);
  const l = t.rows[0];
  if (l === undefined) throw new ErreurMetier('JOB_NOT_FOUND', 404, 'tâche introuvable');
  if (l.etat !== 'ECHOUEE')
    throw new ErreurMetier('MAINTENANCE_TASK_NOT_FAILED', 409, `seule une tâche ECHOUEE se relance (état : ${l.etat})`);
  const vers = await transitionner(c, x, id, 'reprendre');
  await auditer(c, {
    auteur: x.auteur,
    action: 'maintenance.tache_relancee',
    ressource: `tache/${id}`,
    apres: { type: l.type, etat: vers, motif },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return vers;
}

export async function reprendreFile(
  c: Client,
  x: Contexte,
  o: { type?: string; max: number; motif: string },
): Promise<{ reprises: string[]; restantes: number }> {
  const max = Math.min(Math.max(1, Math.trunc(o.max)), REPRISE_MAX_PAR_APPEL);
  const r = await c.query<{ id: string }>(
    `SELECT id FROM taches WHERE etat = 'ECHOUEE' AND ($1::text IS NULL OR type = $1)
      ORDER BY cree_le, id LIMIT $2 FOR UPDATE`,
    [o.type ?? null, max],
  );
  const reprises: string[] = [];
  for (const { id } of r.rows) {
    await transitionner(c, x, id, 'reprendre');
    reprises.push(id);
  }
  const reste = await c.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM taches WHERE etat = 'ECHOUEE' AND ($1::text IS NULL OR type = $1)",
    [o.type ?? null],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'maintenance.file_reprise',
    ressource: `taches${o.type !== undefined ? `/${o.type}` : ''}`,
    apres: { reprises: reprises.length, type: o.type ?? null, motif: o.motif },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { reprises, restantes: reste.rows[0]?.n ?? 0 };
}

// ---------------------------------------------------------------------------------------------------------------
// Redémarrage d'un service (port : l'exécution réelle dépend de la grappe, NON VÉRIFIÉ ici)
// ---------------------------------------------------------------------------------------------------------------

export interface ServiceRedemarrable {
  readonly nom: string;
  readonly description: string;
}
export interface PorteRedemarrage {
  readonly services: readonly ServiceRedemarrable[];
  redemarrer(nom: string): Promise<void>;
}

/**
 * Redémarre un service de la LISTE BLANCHE de la porte. Garde-fous : nom connu, pause de 120 s entre deux demandes
 * du même service (lue dans le journal d'audit scellé), demande journalisée AVANT l'exécution, résultat journalisé après.
 */
export async function redemarrerService(
  pool: pg.Pool,
  porte: PorteRedemarrage | undefined,
  x: Contexte,
  nom: string,
  motif: string,
): Promise<{ service: string; resultat: 'redemarre' }> {
  if (porte === undefined)
    throw new ErreurMetier(
      'MAINTENANCE_RESTART_NOT_CONFIGURED',
      503,
      'redémarrage de service non configuré (SOUVERAIN_REDEMARRAGE_SERVICES absente) : rien n’est simulé',
    );
  if (!porte.services.some((s) => s.nom === nom))
    throw new ErreurMetier('MAINTENANCE_SERVICE_UNKNOWN', 404, 'service absent de la liste blanche de redémarrage');
  const ressource = `service/${nom}`;
  const recent = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM journal_audit
      WHERE action = 'maintenance.service_redemarrage_demande' AND ressource = $1
        AND date > now() - make_interval(secs => $2)`,
    [ressource, PAUSE_REDEMARRAGE_S],
  );
  if ((recent.rows[0]?.n ?? 0) > 0)
    throw new ErreurMetier(
      'MAINTENANCE_RESTART_TOO_SOON',
      429,
      `ce service a déjà été redémarré il y a moins de ${String(PAUSE_REDEMARRAGE_S)} s`,
    );
  const journaliser = async (action: string, apres: Record<string, unknown>): Promise<void> => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await auditer(c, { auteur: x.auteur, action, ressource, apres, ...(x.adresse ? { adresse: x.adresse } : {}) });
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  };
  await journaliser('maintenance.service_redemarrage_demande', { motif });
  try {
    await porte.redemarrer(nom);
  } catch {
    await journaliser('maintenance.service_redemarrage_echec', {});
    throw new ErreurMetier('MAINTENANCE_RESTART_FAILED', 502, 'le redémarrage a échoué (voir le journal de la grappe)');
  }
  await journaliser('maintenance.service_redemarre', {});
  return { service: nom, resultat: 'redemarre' };
}

// ---------------------------------------------------------------------------------------------------------------
// Tableau de maintenance
// ---------------------------------------------------------------------------------------------------------------

export interface VersionsDeployees {
  readonly api: string;
  readonly panneau: string;
  readonly commit?: string;
}

export interface Alerte {
  readonly source: string;
  readonly niveau: 'alerte' | 'erreur';
  readonly code: string;
  readonly depuis: string | null;
}

/** Jointure de la lecture : une requête par domaine, toutes en lecture seule, sur des tables réelles. */
export async function lireTableau(
  pool: Pick<pg.Pool, 'query'>,
  versions: VersionsDeployees,
  maintenant: Date,
): Promise<Record<string, unknown>> {
  const q = async <T extends Record<string, unknown>>(sql: string, p: unknown[] = []): Promise<T[]> =>
    (await pool.query<T>(sql, p)).rows;
  const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

  const noeuds = await q<{ id: string; nom_hote: string | null; region: string; roles: string[]; etat: string }>(
    "SELECT id, nom_hote, region, roles, etat FROM noeuds WHERE etat <> 'RETIRE' ORDER BY region, nom_hote NULLS LAST, id LIMIT 500",
  );
  const parEtatNoeuds: Record<string, number> = {};
  for (const n of noeuds) parEtatNoeuds[n.etat] = (parEtatNoeuds[n.etat] ?? 0) + 1;

  const services = await q<{ code: string; region: string; etat: string; resultat_tests: string | null }>(
    'SELECT code, region, etat, resultat_tests FROM services_transverses ORDER BY code, region',
  );
  const applications = await q<{
    id: string;
    nom: string;
    etat: string;
    numero: number | null;
    empreinte_image: string | null;
    deploye_le: Date | null;
  }>(
    `SELECT a.id, a.nom, a.etat, d.numero, d.empreinte_image, d.cree_le AS deploye_le
       FROM applications a LEFT JOIN deploiements d ON d.application_id = a.id AND d.etat = 'ACTIF'
      WHERE a.etat <> 'SUPPRIMEE' ORDER BY a.nom LIMIT 500`,
  );
  const taches = await q<{ etat: string; n: number }>('SELECT etat, count(*)::int AS n FROM taches GROUP BY etat');
  const bloquees = await q<{
    id: string;
    type: string;
    etat: string;
    tentatives: number;
    erreur_code: string | null;
    maj_le: Date;
  }>(
    `SELECT id, type, etat, tentatives, erreur_code, maj_le FROM taches
      WHERE etat = 'ECHOUEE' OR (etat IN ('EN_FILE', 'EN_COURS', 'COMPENSATION') AND maj_le < $1::timestamptz - make_interval(mins => $2))
      ORDER BY maj_le LIMIT 50`,
    [maintenant, SEUIL_TACHE_BLOQUEE_MIN],
  );
  const constructions = await q<{ total: number; dernieres_24h: number; derniere: Date | null }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE construit_le > $1::timestamptz - interval '24 hours')::int AS dernieres_24h,
            max(construit_le) AS derniere FROM constructions`,
    [maintenant],
  );
  const sortants = await q<{ etat: string; n: number }>(
    'SELECT etat, count(*)::int AS n FROM pont_sortants GROUP BY etat',
  );
  const arrets = await q<{ id: string; decide_le: Date; organisation_id: string | null }>(
    'SELECT id, decide_le, organisation_id FROM pont_courriel_arrets WHERE leve_le IS NULL ORDER BY decide_le DESC LIMIT 20',
  );
  const alertesSauv = await q<{ cle: string; type: string; niveau: 'alerte' | 'erreur'; alerte_le: Date }>(
    'SELECT cle, type, niveau, alerte_le FROM alertes_sauvegarde ORDER BY alerte_le DESC LIMIT 50',
  );
  const disjoncteurs = await q<{ region: string; ouvert_le: Date }>(
    "SELECT region, ouvert_le FROM remediation_disjoncteur WHERE etat = 'OUVERT' ORDER BY region",
  );
  const escaladees = await q<{ ressource: string; maj_le: Date }>(
    "SELECT ressource, maj_le FROM remediation_ressources WHERE etat = 'ESCALADEE' ORDER BY maj_le DESC LIMIT 50",
  );
  const derniereSauvegarde = await q<{ sujet: string; fin: Date | null; declencheur: string }>(
    "SELECT sujet, fin, declencheur FROM sauvegardes WHERE etat = 'REUSSIE' ORDER BY fin DESC NULLS LAST LIMIT 1",
  );
  const echecsSauvegarde = await q<{ n: number }>(
    "SELECT count(*)::int AS n FROM sauvegardes WHERE etat = 'ECHEC' AND debut > $1::timestamptz - interval '7 days'",
    [maintenant],
  );
  const dernierExercice = await q<{ type: string; periode: string; etat: string; fin: Date | null }>(
    'SELECT type, periode, etat, fin FROM exercices_restauration ORDER BY debut DESC LIMIT 1',
  );
  const certificats = await q<{ role: string; sujet: string; fin_validite: Date }>(
    `SELECT role, sujet, fin_validite FROM inventaire_certificats
      WHERE fin_validite < $1::timestamptz + make_interval(days => $2) ORDER BY fin_validite LIMIT 100`,
    [maintenant, HORIZON_CERTIFICATS_JOURS],
  );
  const quotas = await q<{ cle: string; valeur: number }>('SELECT cle, valeur FROM quotas_registre ORDER BY cle');
  const fenetres = (await listerFenetres(pool, { limite: 200 })).filter(
    (f) => f.etat === 'EN_COURS' || f.etat === 'PLANIFIEE',
  );

  const alertes: Alerte[] = [
    ...alertesSauv.map((a) => ({ source: 'sauvegarde', niveau: a.niveau, code: a.type, depuis: iso(a.alerte_le) })),
    ...disjoncteurs.map((d) => ({
      source: 'disjoncteur',
      niveau: 'erreur' as const,
      code: `DISJONCTEUR_OUVERT:${d.region}`,
      depuis: iso(d.ouvert_le),
    })),
    ...escaladees.map((e) => ({
      source: 'remediation',
      niveau: 'alerte' as const,
      code: `RESSOURCE_ESCALADEE:${e.ressource}`,
      depuis: iso(e.maj_le),
    })),
    ...arrets.map((a) => ({
      source: 'pont_courriel',
      niveau: 'alerte' as const,
      code: 'PONT_ARRETE',
      depuis: iso(a.decide_le),
    })),
    ...noeuds
      .filter((n) => n.etat === 'INJOIGNABLE' || n.etat === 'QUARANTAINE')
      .map((n) => ({ source: 'noeud', niveau: 'erreur' as const, code: `NOEUD_${n.etat}`, depuis: null })),
    ...certificats
      .filter((c) => c.fin_validite.getTime() < maintenant.getTime())
      .map((c) => ({
        source: 'certificat',
        niveau: 'erreur' as const,
        code: `CERTIFICAT_EXPIRE:${c.role}`,
        depuis: iso(c.fin_validite),
      })),
  ];

  return {
    genereLe: maintenant.toISOString(),
    versions,
    noeuds: {
      total: noeuds.length,
      parEtat: parEtatNoeuds,
      liste: noeuds.map((n) => ({ id: n.id, nomHote: n.nom_hote, region: n.region, roles: n.roles, etat: n.etat })),
    },
    services: services.map((s) => ({ code: s.code, region: s.region, etat: s.etat, resultatTests: s.resultat_tests })),
    applications: applications.map((a) => ({
      id: a.id,
      nom: a.nom,
      etat: a.etat,
      deploiement: a.numero,
      empreinteImage: a.empreinte_image,
      deployeLe: iso(a.deploye_le),
    })),
    taches: {
      parEtat: Object.fromEntries(taches.map((t) => [t.etat, t.n])),
      seuilBlocageMinutes: SEUIL_TACHE_BLOQUEE_MIN,
      bloquees: bloquees.map((t) => ({
        id: t.id,
        type: t.type,
        etat: t.etat,
        tentatives: t.tentatives,
        erreurCode: t.erreur_code,
        majLe: iso(t.maj_le),
      })),
    },
    constructions: {
      total: constructions[0]?.total ?? 0,
      dernieres24h: constructions[0]?.dernieres_24h ?? 0,
      derniere: iso(constructions[0]?.derniere ?? null),
    },
    pontCourriel: {
      file: Object.fromEntries(sortants.map((s) => [s.etat, s.n])),
      arretsEnVigueur: arrets.length,
    },
    alertes,
    sauvegardes: {
      derniere:
        derniereSauvegarde[0] === undefined
          ? null
          : {
              sujet: derniereSauvegarde[0].sujet,
              fin: iso(derniereSauvegarde[0].fin),
              declencheur: derniereSauvegarde[0].declencheur,
            },
      echecsSurSeptJours: echecsSauvegarde[0]?.n ?? 0,
      dernierEssaiRestauration:
        dernierExercice[0] === undefined
          ? null
          : {
              type: dernierExercice[0].type,
              periode: dernierExercice[0].periode,
              etat: dernierExercice[0].etat,
              fin: iso(dernierExercice[0].fin),
            },
    },
    certificats: {
      horizonJours: HORIZON_CERTIFICATS_JOURS,
      proches: certificats.map((c) => ({
        role: c.role,
        sujet: c.sujet,
        finValidite: c.fin_validite.toISOString(),
        joursRestants: Math.floor((c.fin_validite.getTime() - maintenant.getTime()) / 86_400_000),
      })),
    },
    quotas: quotas.map((k) => ({ cle: k.cle, valeur: k.valeur })),
    fenetres: fenetres.map((f) => ({
      id: f.id,
      titre: f.titre,
      etat: f.etat,
      debut: f.debut.toISOString(),
      fin: f.fin.toISOString(),
      pageMaintenance: f.pageMaintenance,
      suspendreAlertes: f.suspendreAlertes,
    })),
  };
}
