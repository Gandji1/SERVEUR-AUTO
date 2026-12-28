import type pg from 'pg';
import { ErreurMetier } from './erreurs.js';
import type { MoteurSauvegardes, Sujet } from './sauvegardes.js';
import { restaurerSujet, type SourceVerifiable, type VerificationElement } from './sauvegardes-restauration.js';

/**
 * BAK-06 (T3-04) — exercices de restauration : « une sauvegarde jamais restaurée n'est pas déclarée valide ».
 *
 *  - chaque SEMAINE, un échantillon d'applications (et de données de plateforme) est restauré dans un espace
 *    isolé, puis contrôlé (relecture comparée à la sauvegarde) ; les sauvegardes jamais restaurées passent d'abord ;
 *  - chaque MOIS, au moins une application de CHAQUE classe de service ;
 *  - chaque SEMESTRE, l'exercice de perte d'un site : il ne s'automatise pas (machines vierges, TST-22) — le moteur
 *    en ENREGISTRE le résultat (durée mesurée, preuve signée) et ALERTE si un semestre se termine sans exercice réussi ;
 *  - un exercice qui échoue alerte tout de suite ; une période close sans exercice réussi alerte une fois.
 *
 * Les périodes sont en UTC : semaine ISO 8601, mois civil, semestre civil. Aucune restauration n'a lieu hors espace
 * isolé : un exercice ne touche jamais à la donnée en service.
 */

export type TypeExercice = 'echantillon_hebdomadaire' | 'classe_mensuelle' | 'perte_de_site';
export const CLASSES = ['statique', 'bronze', 'argent', 'or'] as const;
export type Classe = (typeof CLASSES)[number];

/**
 * Part des sujets restaurés chaque semaine. Valeur POSÉE SANS SOURCE (le TDR dit « un échantillon » sans le dimensionner) :
 * décision du MOA ; au moins un sujet par semaine quel que soit le parc.
 */
export const FRACTION_ECHANTILLON_DEFAUT = 0.1;
const ECHECS_PAR_PERIODE_MAX = 3;
const EN_COURS_MAX_MS = 2 * 3_600_000;
const JOUR_MS = 86_400_000;

export interface PorteSourcesVerifiables {
  pour(sujet: Sujet): Promise<SourceVerifiable | undefined>;
}

export interface MoteurExercices extends MoteurSauvegardes {
  readonly verifiables: PorteSourcesVerifiables;
  readonly fractionEchantillon?: number;
  /** Sites dont la perte est exercée chaque semestre (aucun : aucune obligation, aucune alerte). */
  readonly sites?: readonly string[];
}

const maintenant = (m: MoteurSauvegardes): Date => m.maintenant?.() ?? new Date();
const deuxChiffres = (n: number): string => String(n).padStart(2, '0');

/** Semaine ISO 8601 (lundi, UTC) : « AAAA-Www ». */
export function semaineIso(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const jour = t.getUTCDay() === 0 ? 7 : t.getUTCDay();
  t.setUTCDate(t.getUTCDate() + 4 - jour); // le jeudi de la semaine donne l'année ISO
  const debutAnnee = Date.UTC(t.getUTCFullYear(), 0, 1);
  const semaine = Math.ceil(((t.getTime() - debutAnnee) / JOUR_MS + 1) / 7);
  return `${String(t.getUTCFullYear())}-W${deuxChiffres(semaine)}`;
}

export function periodeDe(type: TypeExercice, d: Date): string {
  if (type === 'echantillon_hebdomadaire') return semaineIso(d);
  if (type === 'classe_mensuelle') return `${String(d.getUTCFullYear())}-${deuxChiffres(d.getUTCMonth() + 1)}`;
  return `${String(d.getUTCFullYear())}-S${d.getUTCMonth() < 6 ? '1' : '2'}`;
}

/** Bornes [début, fin[ d'une période. */
export function bornesPeriode(periode: string): { debut: Date; fin: Date } {
  const sem = /^(\d{4})-W(\d{2})$/.exec(periode);
  if (sem !== null) {
    const annee = Number(sem[1]);
    const w = Number(sem[2]);
    const quatre = new Date(Date.UTC(annee, 0, 4));
    const jour = quatre.getUTCDay() === 0 ? 7 : quatre.getUTCDay();
    const debut = new Date(quatre.getTime() + ((w - 1) * 7 - (jour - 1)) * JOUR_MS);
    return { debut, fin: new Date(debut.getTime() + 7 * JOUR_MS) };
  }
  const mois = /^(\d{4})-(\d{2})$/.exec(periode);
  if (mois !== null) {
    const a = Number(mois[1]);
    const mm = Number(mois[2]) - 1;
    return { debut: new Date(Date.UTC(a, mm, 1)), fin: new Date(Date.UTC(a, mm + 1, 1)) };
  }
  const s = /^(\d{4})-S([12])$/.exec(periode);
  if (s !== null) {
    const a = Number(s[1]);
    return s[2] === '1'
      ? { debut: new Date(Date.UTC(a, 0, 1)), fin: new Date(Date.UTC(a, 6, 1)) }
      : { debut: new Date(Date.UTC(a, 6, 1)), fin: new Date(Date.UTC(a + 1, 0, 1)) };
  }
  throw new Error(`période invalide : ${periode}`);
}

/** Période qui précède immédiatement `periode`. */
export function periodePrecedente(type: TypeExercice, periode: string): string {
  const { debut } = bornesPeriode(periode);
  return periodeDe(type, new Date(debut.getTime() - 1));
}

async function alerter(
  m: MoteurSauvegardes,
  cle: string,
  type: 'exercice_manque' | 'exercice_echec',
  message: string,
  champs: Record<string, unknown>,
): Promise<boolean> {
  const r = await m.pool.query(
    "INSERT INTO alertes_sauvegarde (cle, type, niveau, alerte_le) VALUES ($1, $2, 'erreur', $3) ON CONFLICT (cle) DO NOTHING",
    [cle, type, maintenant(m)],
  );
  if (r.rowCount !== 1) return false;
  m.alerter?.('erreur', message, champs);
  return true;
}

export interface BilanExercice {
  readonly id: string;
  readonly etat: 'REUSSI' | 'ECHEC';
  readonly verifications: readonly VerificationElement[];
}

/** Espace isolé d'un exercice : propre à l'exercice, jamais partagé avec la donnée en service. */
const espaceDe = (id: string): string => `ex${id.replace(/-/g, '').slice(-12)}`;

/**
 * Un exercice de restauration : sauvegarde choisie restaurée dans un espace isolé, contrôlée, puis l'espace est
 * retiré. REUSSI seulement si TOUS les éléments sont conformes ; sinon ECHEC, alerté.
 */
export async function executerExercice(
  m: MoteurExercices,
  o: {
    type: 'echantillon_hebdomadaire' | 'classe_mensuelle';
    periode: string;
    classe?: Classe;
    sujet: Sujet;
    sauvegardeId: string;
  },
): Promise<BilanExercice> {
  const debut = maintenant(m);
  const ins = await m.pool.query<{ id: string }>(
    `INSERT INTO exercices_restauration (type, periode, classe, sujet, sauvegarde_id, auteur, debut)
     VALUES ($1, $2, $3, $4, $5, 'systeme:exercices', $6) RETURNING id`,
    [o.type, o.periode, o.classe ?? null, o.sujet, o.sauvegardeId, debut],
  );
  const id = ins.rows[0]?.id ?? '';
  const terminer = async (
    etat: 'REUSSI' | 'ECHEC',
    resultat: Record<string, unknown>,
    code: string | null,
  ): Promise<void> => {
    await m.pool.query(
      "UPDATE exercices_restauration SET etat = $2, erreur_code = $3, fin = $4, resultat = $5 WHERE id = $1 AND etat = 'EN_COURS'",
      [id, etat, code, maintenant(m), JSON.stringify(resultat)],
    );
  };
  try {
    const source = await m.verifiables.pour(o.sujet);
    if (source === undefined) throw new ErreurMetier('BACKUP_SOURCE_ABSENTE', 422, `aucune source pour ${o.sujet}`);
    const rapport = await restaurerSujet(m, source, {
      sujet: o.sujet,
      sauvegardeId: o.sauvegardeId,
      cible: { lieu: 'isole', espace: espaceDe(id) },
      auteur: 'systeme:exercices',
      nettoyer: true,
    });
    const resultat = {
      sauvegarde: rapport.sauvegarde,
      restaures: rapport.restaures,
      verifications: rapport.verifications,
      duree_ms: maintenant(m).getTime() - debut.getTime(),
    };
    if (!rapport.conforme) {
      await terminer('ECHEC', resultat, 'RESTORE_NON_CONFORME');
      await alerter(
        m,
        `exercice_echec:${id}`,
        'exercice_echec',
        `exercice de restauration non conforme : ${o.sujet} (BAK-06)`,
        {
          exercice: id,
          sujet: o.sujet,
          type: o.type,
        },
      );
      return { id, etat: 'ECHEC', verifications: rapport.verifications };
    }
    await terminer('REUSSI', resultat, null);
    return { id, etat: 'REUSSI', verifications: rapport.verifications };
  } catch (e) {
    const code = e instanceof ErreurMetier ? e.code : 'EXERCICE_ECHEC';
    await terminer('ECHEC', { duree_ms: maintenant(m).getTime() - debut.getTime() }, code);
    await alerter(
      m,
      `exercice_echec:${id}`,
      'exercice_echec',
      `exercice de restauration échoué : ${o.sujet} (BAK-06)`,
      {
        exercice: id,
        sujet: o.sujet,
        type: o.type,
        code,
      },
    );
    return { id, etat: 'ECHEC', verifications: [] };
  }
}

interface Candidat {
  readonly sujet: Sujet;
  readonly classe: Classe | null;
  readonly sauvegardeId: string;
  /** Dernière restauration réussie de ce sujet (toute période), null si jamais. */
  readonly dernierExercice: Date | null;
}

/**
 * Sujets restaurables : application active (ou donnée de plateforme) qui a une sauvegarde réussie, avec sa dernière
 * sauvegarde réussie. Ordre : jamais restaurés d'abord, puis le plus anciennement restauré (la rotation couvre tout le
 * parc), puis l'identifiant (déterminisme).
 */
export async function candidats(m: MoteurSauvegardes): Promise<Candidat[]> {
  const r = await m.pool.query<{
    sujet: string;
    classe: Classe | null;
    sauvegarde_id: string;
    dernier: Date | null;
  }>(
    `SELECT s.sujet, a.classe, s.id AS sauvegarde_id,
            (SELECT max(x.fin) FROM exercices_restauration x WHERE x.sujet = s.sujet AND x.etat = 'REUSSI') AS dernier
       FROM (SELECT DISTINCT ON (sujet) id, sujet FROM sauvegardes WHERE etat = 'REUSSIE' ORDER BY sujet, fin DESC, id DESC) s
       LEFT JOIN applications a ON a.id = (CASE WHEN s.sujet LIKE 'application:%' THEN substr(s.sujet, 13)::uuid END)
      WHERE s.sujet LIKE 'plateforme:%' OR a.etat = ANY($1)
      ORDER BY dernier NULLS FIRST, s.sujet`,
    [['EN_SERVICE', 'DEGRADEE', 'ARRETEE', 'DESACTIVEE', 'SUSPENDUE', 'MISE_A_JOUR', 'RETOUR_ARRIERE']],
  );
  return r.rows.map((l) => ({
    sujet: l.sujet as Sujet,
    classe: l.classe,
    sauvegardeId: l.sauvegarde_id,
    dernierExercice: l.dernier,
  }));
}

/** Taille de l'échantillon hebdomadaire : une fraction du parc, au moins un sujet. */
export const tailleEchantillon = (parc: number, fraction: number): number =>
  parc === 0 ? 0 : Math.max(1, Math.ceil(parc * fraction));

async function compte(
  pool: pg.Pool,
  type: TypeExercice,
  periode: string,
  extra?: { classe?: Classe; sujet?: string },
): Promise<{ actifs: number; echecs: number; sujets: Set<string> }> {
  const r = await pool.query<{ etat: string; sujet: string }>(
    `SELECT etat, sujet FROM exercices_restauration WHERE type = $1 AND periode = $2
        AND ($3::text IS NULL OR classe = $3) AND ($4::text IS NULL OR sujet = $4)`,
    [type, periode, extra?.classe ?? null, extra?.sujet ?? null],
  );
  return {
    actifs: r.rows.filter((l) => l.etat !== 'ECHEC').length,
    echecs: r.rows.filter((l) => l.etat === 'ECHEC').length,
    sujets: new Set(r.rows.map((l) => l.sujet)),
  };
}

export interface BilanExercices {
  readonly executes: readonly BilanExercice[];
  readonly alertes: readonly string[];
}

/** Exercice interrompu (processus mort) : échec alerté. */
async function clore(m: MoteurSauvegardes): Promise<void> {
  const t = maintenant(m);
  const r = await m.pool.query<{ id: string; sujet: string }>(
    "SELECT id, sujet FROM exercices_restauration WHERE etat = 'EN_COURS' AND debut < $1",
    [new Date(t.getTime() - EN_COURS_MAX_MS)],
  );
  for (const l of r.rows) {
    await m.pool.query(
      "UPDATE exercices_restauration SET etat = 'ECHEC', erreur_code = 'EXERCICE_INTERROMPU', fin = $2 WHERE id = $1 AND etat = 'EN_COURS'",
      [l.id, t],
    );
    await alerter(
      m,
      `exercice_echec:${l.id}`,
      'exercice_echec',
      `exercice de restauration interrompu : ${l.sujet} (BAK-06)`,
      {
        exercice: l.id,
        sujet: l.sujet,
      },
    );
  }
}

/**
 * BAK-06 : planifie et exécute les exercices dus (échantillon de la semaine, une application de chaque classe pour le
 * mois), puis alerte pour toute période CLOSE sans exercice réussi. Rejouable à volonté (INV-07) : un exercice
 * déjà fait ou en cours pour la période n'est pas refait ; un sujet en échec est repris, trois fois au plus par période.
 */
export async function planifierExercices(m: MoteurExercices): Promise<BilanExercices> {
  const t = maintenant(m);
  await clore(m);
  const executes: BilanExercice[] = [];
  const parc = await candidats(m);

  // Échantillon hebdomadaire.
  const semaine = periodeDe('echantillon_hebdomadaire', t);
  const cible = tailleEchantillon(parc.length, m.fractionEchantillon ?? FRACTION_ECHANTILLON_DEFAUT);
  let reussis = (await compte(m.pool, 'echantillon_hebdomadaire', semaine)).actifs;
  for (const c of parc) {
    if (reussis >= cible) break;
    const sujetCompte = await compte(m.pool, 'echantillon_hebdomadaire', semaine, { sujet: c.sujet });
    if (sujetCompte.actifs > 0 || sujetCompte.echecs >= ECHECS_PAR_PERIODE_MAX) continue;
    const b = await executerExercice(m, {
      type: 'echantillon_hebdomadaire',
      periode: semaine,
      sujet: c.sujet,
      sauvegardeId: c.sauvegardeId,
    });
    executes.push(b);
    if (b.etat === 'REUSSI') reussis++;
  }

  // Une application de chaque classe, chaque mois.
  const mois = periodeDe('classe_mensuelle', t);
  for (const classe of CLASSES) {
    const deLaClasse = parc.filter((c) => c.classe === classe);
    if (deLaClasse.length === 0) continue;
    const f = await compte(m.pool, 'classe_mensuelle', mois, { classe });
    if (f.actifs > 0 || f.echecs >= ECHECS_PAR_PERIODE_MAX) continue;
    for (const c of deLaClasse) {
      const dejaCeSujet = await compte(m.pool, 'classe_mensuelle', mois, { classe, sujet: c.sujet });
      if (dejaCeSujet.echecs >= ECHECS_PAR_PERIODE_MAX) continue;
      const b = await executerExercice(m, {
        type: 'classe_mensuelle',
        periode: mois,
        classe,
        sujet: c.sujet,
        sauvegardeId: c.sauvegardeId,
      });
      executes.push(b);
      if (b.etat === 'REUSSI') break;
    }
  }

  return { executes, alertes: await alerterManques(m) };
}

/**
 * Périodes closes sans exercice réussi : une alerte par période (INV-07). Les obligations commencent au premier
 * exercice enregistré : on n'alerte pas sur les périodes d'avant la mise en service des exercices.
 */
export async function alerterManques(m: MoteurExercices): Promise<string[]> {
  const t = maintenant(m);
  const emises: string[] = [];
  const premier = await m.pool.query<{ debut: Date | null }>('SELECT min(debut) AS debut FROM exercices_restauration');
  const depuis = premier.rows[0]?.debut ?? null;
  if (depuis === null) {
    // Angle mort : aucun exercice n'a JAMAIS tourné. Référence = première sauvegarde réussie ; au-delà d'une période
    // (une semaine) sans aucun exercice, alerte (une par semaine tant que rien n'a tourné, INV-07).
    const ref = await m.pool.query<{ premiere: Date | null }>(
      "SELECT min(fin) AS premiere FROM sauvegardes WHERE etat IN ('REUSSIE', 'EXPIREE')",
    );
    const premiere = ref.rows[0]?.premiere ?? null;
    if (premiere !== null && t.getTime() - premiere.getTime() > 7 * JOUR_MS) {
      const cle = `exercice_manque:jamais_execute:${semaineIso(t)}`;
      if (
        await alerter(
          m,
          cle,
          'exercice_manque',
          `aucun exercice de restauration n'a jamais tourné depuis la première sauvegarde réussie (${premiere.toISOString().slice(0, 10)}) (BAK-06)`,
          { type: 'jamais_execute', premiereSauvegarde: premiere.toISOString() },
        )
      )
        emises.push(cle);
    }
    return emises;
  }
  const due = (periode: string): boolean => {
    const b = bornesPeriode(periode);
    return b.debut >= bornesPeriode(periodeDe('echantillon_hebdomadaire', depuis)).debut && b.fin <= t;
  };
  const emettre = async (cle: string, message: string, champs: Record<string, unknown>): Promise<void> => {
    if (await alerter(m, cle, 'exercice_manque', message, champs)) emises.push(cle);
  };
  const reussi = async (
    type: TypeExercice,
    periode: string,
    extra?: { classe?: Classe; sujet?: string },
  ): Promise<boolean> => {
    const r = await m.pool.query(
      `SELECT 1 FROM exercices_restauration WHERE type = $1 AND periode = $2 AND etat = 'REUSSI'
          AND ($3::text IS NULL OR classe = $3) AND ($4::text IS NULL OR sujet = $4) LIMIT 1`,
      [type, periode, extra?.classe ?? null, extra?.sujet ?? null],
    );
    return r.rowCount === 1;
  };

  const semainePrecedente = periodePrecedente('echantillon_hebdomadaire', periodeDe('echantillon_hebdomadaire', t));
  if (due(semainePrecedente) && !(await reussi('echantillon_hebdomadaire', semainePrecedente)))
    await emettre(
      `exercice_manque:echantillon_hebdomadaire:${semainePrecedente}`,
      `aucun échantillon restauré pendant la semaine ${semainePrecedente} (BAK-06)`,
      { type: 'echantillon_hebdomadaire', periode: semainePrecedente },
    );

  const moisPrecedent = periodePrecedente('classe_mensuelle', periodeDe('classe_mensuelle', t));
  if (due(moisPrecedent)) {
    const fin = bornesPeriode(moisPrecedent).fin;
    // Classes qui avaient une application sauvegardée avec succès avant la fin du mois.
    const classes = await m.pool.query<{ classe: Classe }>(
      `SELECT DISTINCT a.classe FROM sauvegardes s JOIN applications a ON a.id = s.application_id
        WHERE s.etat IN ('REUSSIE', 'EXPIREE') AND s.fin < $1`,
      [fin],
    );
    for (const { classe } of classes.rows)
      if (!(await reussi('classe_mensuelle', moisPrecedent, { classe })))
        await emettre(
          `exercice_manque:classe_mensuelle:${moisPrecedent}:${classe}`,
          `aucune application de classe ${classe} restaurée pendant ${moisPrecedent} (BAK-06)`,
          { type: 'classe_mensuelle', periode: moisPrecedent, classe },
        );
  }

  const semestrePrecedent = periodePrecedente('perte_de_site', periodeDe('perte_de_site', t));
  if (due(semestrePrecedent))
    for (const site of m.sites ?? [])
      if (!(await reussi('perte_de_site', semestrePrecedent, { sujet: `site:${site}` })))
        await emettre(
          `exercice_manque:perte_de_site:${semestrePrecedent}:${site}`,
          `exercice de perte du site ${site} non réussi pendant ${semestrePrecedent} (BAK-06)`,
          { type: 'perte_de_site', periode: semestrePrecedent, site },
        );
  return emises;
}

/**
 * BAK-06 : exercice de perte d'un site (TST-22). Il se fait sur machines vierges, hors de ce moteur ; son résultat
 * est ENREGISTRÉ ici : durée mesurée, objectif (RTO) tenu ou non, référence de la preuve signée. Un exercice non réussi
 * alerte tout de suite. `reussi` est refusé si le RTO n'est pas tenu : l'enregistrement ne dit jamais plus que la mesure.
 */
export async function enregistrerExercicePerteDeSite(
  m: MoteurSauvegardes,
  o: {
    site: string;
    debut: Date;
    fin: Date;
    rtoSecondes: number;
    preuve: string;
    reussi: boolean;
    auteur: string;
  },
): Promise<{ id: string; etat: 'REUSSI' | 'ECHEC' }> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(o.site)) throw new ErreurMetier('EXERCICE_INVALIDE', 422, 'site invalide');
  // Aucune valeur par défaut inventée : le RTO (objectif) et la preuve signée sont FOURNIS, sinon l'enregistrement est refusé.
  if (typeof o.rtoSecondes !== 'number' || !Number.isFinite(o.rtoSecondes) || o.rtoSecondes <= 0)
    throw new ErreurMetier('EXERCICE_INVALIDE', 422, 'RTO fourni et strictement positif requis');
  if (typeof o.preuve !== 'string' || o.preuve === '')
    throw new ErreurMetier('EXERCICE_INVALIDE', 422, 'preuve signée requise');
  if (o.fin < o.debut) throw new ErreurMetier('EXERCICE_INVALIDE', 422, 'fin avant le début');
  if (!/^[A-Za-z0-9_./-]{1,200}$/.test(o.preuve))
    throw new ErreurMetier('EXERCICE_INVALIDE', 422, 'référence de preuve invalide');
  const duree = Math.round((o.fin.getTime() - o.debut.getTime()) / 1000);
  const tenu = duree <= o.rtoSecondes;
  const reussi = o.reussi && tenu;
  const periode = periodeDe('perte_de_site', o.debut);
  const sujet = `site:${o.site}`;
  // Les droits de l'API n'autorisent que l'ouverture (EN_COURS) puis la clôture : même chemin que les exercices automatiques.
  const r = await m.pool
    .query<{ id: string }>(
      `INSERT INTO exercices_restauration (type, periode, sujet, auteur, debut) VALUES ('perte_de_site', $1, $2, $3, $4) RETURNING id`,
      [periode, sujet, o.auteur, o.debut],
    )
    .catch((e: unknown) => {
      // Un exercice non échoué existe déjà pour ce site et ce semestre : un seul par période (index unique).
      if ((e as { code?: string }).code === '23505')
        throw new ErreurMetier(
          'EXERCICE_DEJA_ENREGISTRE',
          409,
          `exercice de ${o.site} déjà enregistré pour ${periode}`,
        );
      throw e;
    });
  await m.pool.query(
    "UPDATE exercices_restauration SET etat = $2, erreur_code = $3, fin = $4, resultat = $5 WHERE id = $1 AND etat = 'EN_COURS'",
    [
      r.rows[0]?.id ?? '',
      reussi ? 'REUSSI' : 'ECHEC',
      reussi ? null : tenu ? 'EXERCICE_NON_REUSSI' : 'RTO_DEPASSE',
      o.fin,
      JSON.stringify({ duree_secondes: duree, rto_secondes: o.rtoSecondes, rto_tenu: tenu, preuve: o.preuve }),
    ],
  );
  const id = r.rows[0]?.id ?? '';
  if (!reussi)
    await alerter(
      m,
      `exercice_echec:${id}`,
      'exercice_echec',
      `exercice de perte du site ${o.site} non réussi (BAK-06)`,
      {
        exercice: id,
        site: o.site,
        rtoTenu: tenu,
      },
    );
  return { id, etat: reussi ? 'REUSSI' : 'ECHEC' };
}

/** BAK-06 : une sauvegarde n'est déclarée valide que si elle a été restaurée avec succès (exercice réussi). */
export async function sauvegardeValidee(m: MoteurSauvegardes, sauvegardeId: string): Promise<boolean> {
  const r = await m.pool.query(
    "SELECT 1 FROM exercices_restauration WHERE sauvegarde_id = $1 AND etat = 'REUSSI' LIMIT 1",
    [sauvegardeId],
  );
  return r.rowCount === 1;
}
