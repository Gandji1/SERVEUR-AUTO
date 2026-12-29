import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { creerPool } from '../donnees/base.js';

/**
 * AUT-17, AUT-15 (T3-12, TST-38, erratum E-29 pt 5) — compte rendu d'autonomie : lit le journal d'audit sur une fenêtre et attribue
 * CHAQUE intervention humaine. Définitions reprises de T3-06 (OBS-11), jamais redéfinies :
 *  - « intervention humaine » = entrée du journal d'audit dont l'auteur est une session humaine `oidc:…`
 *    (apps/api/src/outils/exporter-autonomie.ts, requête `auteur ~ '^oidc:'`) ;
 *  - seuil = 72 h (§3.2 « Humain », infra/supervision/autonomie.py CIBLES.humain_heures).
 * Ce harnais CALCULE ; il ne simule rien (ENG-07). Il ne dit « atteint » que si la fenêtre fait au moins 72 h, que le journal est ordonné,
 * que la source de temps a bien été coupée au début, que les pannes déclarées sont traitées et qu'aucune alerte critique d'horloge
 * ni intervention humaine n'a eu lieu. Le verdict « atteint » n'est une preuve de TST-38 que si le journal est celui d'un essai réel
 * de 72 h (non vérifié ici : banc d'essais longs, matériel). Un test accéléré du calcul n'est PAS cette preuve.
 */
export const SEUIL_HEURES = 72;
export const AUTEUR_HUMAIN = /^oidc:/;
/** Délai toléré entre le début de la fenêtre et l'entrée `automatique.source_perdue`. Valeur SANS SOURCE : décision MOA. */
export const TOLERANCE_COUPURE_MS = 10 * 60_000;
const CRITIQUES_HORLOGE = [
  'automatique.saut_avant',
  'automatique.saut_arriere',
  'automatique.retour_arriere_redemarrage',
  'automatique.derive_depassee',
  'automatique.source_rejetee',
];

export interface InterventionHumaine {
  readonly numero: number;
  readonly date: string;
  readonly auteur: string;
  readonly action: string;
  readonly ressource: string;
}

export type Verdict = 'atteint' | 'non_atteint' | 'non_verifie';

export interface CompteRenduAutonomie {
  readonly fenetre: { readonly debut: string; readonly fin: string; readonly heures: number };
  readonly seuilHeures: number;
  readonly interventionsHumaines: readonly InterventionHumaine[];
  readonly parAuteur: Readonly<Record<string, number>>;
  readonly plusLongueSansHumainHeures: number;
  readonly actionsAutomatiques: number;
  readonly remediations: { readonly traitees: number; readonly attendues: number | null };
  readonly sourceDeTemps: { readonly coupeeLe: string | null; readonly retablieLe: string | null };
  readonly alertesCritiquesHorloge: number;
  readonly anomalies: readonly string[];
  readonly verdict: Verdict;
  readonly motifs: readonly string[];
}

export interface OptionsCompteRendu {
  readonly debut: Date;
  readonly fin: Date;
  /** Pannes simples injectées par le protocole (E-29 pt 5) : toutes doivent être réparées ou escaladées. Absent : non vérifié. */
  readonly pannesInjectees?: number;
  readonly seuilHeures?: number;
  readonly toleranceCoupureMs?: number;
}

export interface LigneJournal {
  readonly numero: string;
  readonly date: Date;
  readonly auteur: string;
  readonly action: string;
  readonly ressource: string;
  readonly resultat: string | null;
}
type Ligne = LigneJournal;

const heures = (ms: number): number => Math.round((ms / 3_600_000) * 100) / 100;

/** Lecture du journal d'audit sur la fenêtre (ordre d'écriture). */
export async function lireJournal(pool: pg.Pool, debut: Date, fin: Date): Promise<LigneJournal[]> {
  const r = await pool.query<Ligne>(
    `SELECT numero::text, date, auteur, action, ressource, apres ->> 'resultat' AS resultat
       FROM journal_audit WHERE date >= $1 AND date <= $2 ORDER BY numero`,
    [debut, fin],
  );
  return r.rows;
}

export async function compteRenduAutonomie(pool: pg.Pool, o: OptionsCompteRendu): Promise<CompteRenduAutonomie> {
  return calculerCompteRendu(await lireJournal(pool, o.debut, o.fin), o);
}

/** Le CALCUL seul, sur des lignes fournies (testable sans attendre 72 h ; il ne prouve rien sur la durée réelle du journal). */
export function calculerCompteRendu(lignes: readonly LigneJournal[], o: OptionsCompteRendu): CompteRenduAutonomie {
  const seuil = o.seuilHeures ?? SEUIL_HEURES;
  const tolerance = o.toleranceCoupureMs ?? TOLERANCE_COUPURE_MS;
  const anomalies: string[] = [];
  for (let i = 1; i < lignes.length; i++) {
    const a = lignes[i - 1] as Ligne;
    const b = lignes[i] as Ligne;
    if (b.date.getTime() < a.date.getTime())
      anomalies.push(
        `journal non ordonné : l'entrée ${b.numero} est datée avant l'entrée ${a.numero} (saut d'horloge arrière)`,
      );
  }
  const humaines = lignes.filter((l) => AUTEUR_HUMAIN.test(l.auteur));
  const interventionsHumaines = humaines.map((l) => ({
    numero: Number(l.numero),
    date: l.date.toISOString(),
    auteur: l.auteur,
    action: l.action,
    ressource: l.ressource,
  }));
  const parAuteur: Record<string, number> = {};
  for (const h of humaines) parAuteur[h.auteur] = (parAuteur[h.auteur] ?? 0) + 1;

  // Plus longue période sans intervention humaine : écarts entre le début, chaque intervention et la fin.
  const bornes = [o.debut.getTime(), ...humaines.map((h) => h.date.getTime()), o.fin.getTime()];
  let plusLongue = 0;
  for (let i = 1; i < bornes.length; i++)
    plusLongue = Math.max(plusLongue, (bornes[i] as number) - (bornes[i - 1] as number));

  const coupure = lignes.find((l) => l.action === 'automatique.source_perdue');
  const retablie = lignes.find(
    (l) => l.action === 'automatique.source_retrouvee' || l.action === 'automatique.horloge_retablie',
  );
  const criti = lignes.filter((l) => CRITIQUES_HORLOGE.includes(l.action)).length;
  const traitees = lignes.filter(
    (l) => (l.action === 'remediation.terminee' && l.resultat === 'reussie') || l.action === 'remediation.escaladee',
  ).length;
  const attendues = o.pannesInjectees ?? null;

  const motifs: string[] = [];
  const fenetreMs = o.fin.getTime() - o.debut.getTime();
  const insuffisant: string[] = [];
  if (fenetreMs < seuil * 3_600_000)
    insuffisant.push(
      `fenêtre de ${String(heures(fenetreMs))} h < ${String(seuil)} h : l'autonomie de ${String(seuil)} h n'est pas démontrable`,
    );
  insuffisant.push(...anomalies);
  if (coupure === undefined || coupure.date.getTime() > o.debut.getTime() + tolerance)
    insuffisant.push(
      'source de temps non coupée au début de la fenêtre (aucune entrée automatique.source_perdue à t0) : essai non conforme à E-29',
    );
  if (attendues === null) insuffisant.push('pannes injectées non déclarées (E-29 pt 5) : réparations non contrôlables');
  const echecs: string[] = [];
  // E-29 pt 5 : AUCUNE intervention humaine dans la fenêtre, y compris une intervention datée exactement à t0 ou à la fin.
  if (humaines.length > 0)
    echecs.push(
      `${String(humaines.length)} intervention(s) humaine(s) : plus longue période sans humain ${String(heures(plusLongue))} h < ${String(seuil)} h`,
    );
  if (criti > 0) echecs.push(`${String(criti)} alerte(s) critique(s) d'horloge (E-29 pt 5 : aucune tolérée)`);
  if (retablie !== undefined && coupure !== undefined && Number(retablie.numero) > Number(coupure.numero))
    echecs.push('la source de temps a été rétablie pendant la fenêtre : essai « source coupée » invalidé');
  if (attendues !== null && traitees < attendues)
    echecs.push(`${String(attendues - traitees)} panne(s) injectée(s) ni réparée(s) ni escaladée(s)`);

  let verdict: Verdict;
  if (insuffisant.length > 0 && echecs.length === 0) {
    verdict = 'non_verifie';
    motifs.push(...insuffisant);
  } else if (echecs.length > 0) {
    verdict = 'non_atteint';
    motifs.push(...echecs, ...insuffisant);
  } else verdict = 'atteint';

  return {
    fenetre: { debut: o.debut.toISOString(), fin: o.fin.toISOString(), heures: heures(fenetreMs) },
    seuilHeures: seuil,
    interventionsHumaines,
    parAuteur,
    plusLongueSansHumainHeures: heures(plusLongue),
    actionsAutomatiques: lignes.filter((l) => l.action.startsWith('automatique.') || l.auteur.startsWith('systeme:'))
      .length,
    remediations: { traitees, attendues },
    sourceDeTemps: { coupeeLe: coupure?.date.toISOString() ?? null, retablieLe: retablie?.date.toISOString() ?? null },
    alertesCritiquesHorloge: criti,
    anomalies,
    verdict,
    motifs,
  };
}

/**
 * Usage : compte-rendu-autonomie --debut <ISO> --fin <ISO> [--pannes <n>]. Environnement : SOUVERAIN_JOURNAL_URL (lecture du journal).
 * Code de sortie : 0 atteint ; 1 non atteint ; 3 non vérifié ; 2 usage.
 */
export async function lancer(
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  ecrire: (t: string) => void,
): Promise<number> {
  const val = (n: string): string | undefined => {
    const i = args.indexOf(n);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const debut = new Date(val('--debut') ?? '');
  const fin = new Date(val('--fin') ?? '');
  const url = env['SOUVERAIN_JOURNAL_URL'];
  const pannes = val('--pannes');
  if (Number.isNaN(debut.getTime()) || Number.isNaN(fin.getTime()) || fin <= debut || url === undefined || url === '') {
    ecrire('usage : compte-rendu-autonomie --debut <ISO> --fin <ISO> [--pannes <n>] (SOUVERAIN_JOURNAL_URL requis)\n');
    return 2;
  }
  const pool = creerPool(url, { max: 1 });
  try {
    const c = await compteRenduAutonomie(pool, {
      debut,
      fin,
      ...(pannes === undefined ? {} : { pannesInjectees: Number(pannes) }),
    });
    ecrire(`${JSON.stringify(c, null, 2)}\n`);
    return c.verdict === 'atteint' ? 0 : c.verdict === 'non_atteint' ? 1 : 3;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  lancer(process.env, process.argv.slice(2), (t) => process.stdout.write(t))
    .then((c) => process.exit(c))
    .catch((e: unknown) => {
      process.stderr.write(`compte-rendu-autonomie : ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(2);
    });
}
