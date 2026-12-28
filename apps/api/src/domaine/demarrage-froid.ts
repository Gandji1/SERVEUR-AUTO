import { DEMARRAGE_A_FROID_MS, TENTATIVES_MAX } from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction } from '../donnees/base.js';
import { chargerConfiguration } from './delestage-moteur.js';
import { verifierConfiguration, type Niveau } from './delestage.js';
import { signalerRetourEnergie, type Deps } from './remediation.js';

/**
 * AUT-02, AUT-06, AUT-07, CLU-20 (T3-08 ; errata E-05 et E-06) — démarrage à froid après coupure totale : ordonnancement.
 *
 * Le graphe unique (infra/socle/demarrage.yaml, AUT-02) fixe l'ordre : une étape ne démarre que lorsque TOUTES ses dépendances
 * sont en service (sonde verte). Les mises sous tension sont ÉTALÉES : deux machines ne sont jamais alimentées à moins du délai de
 * `delestage_configuration` (AUT-06, une seule valeur, aucune par défaut : sans configuration valide, échec fermé). Le chronomètre
 * d'AUT-07 (E-06 pt 3) part quand l'énergie repasse au-dessus du seuil d'INF-10 (niveau de délestage 0) ; il ouvre les 60 minutes
 * de régime de démarrage à froid d'E-05 (`signalerRetourEnergie`) pendant lesquelles la boucle de remédiation ne fait que des
 * relances et refuse, entre autres, le cordon. Une étape qui n'est pas verte au bout de `DELAI_SONDE_MS` est RELANCÉE (jamais autre
 * chose qu'une relance) ; au bout de 3 tentatives elle est en échec, ses dépendantes sont « bloquées », une alerte est émise
 * (escalade, OBS-01) : c'est la seule situation qui exige un humain. Aucune action manuelle n'est demandée par ailleurs.
 * Les actionneurs (mise sous tension, services, sondes) sont des PORTS : l'API n'en livre aucun pour la production.
 */

export type ClasseApp = 'or' | 'argent' | 'bronze' | 'statique';
export const CLASSES: readonly ClasseApp[] = ['or', 'argent', 'bronze', 'statique'];

export interface GrapheDemarrage {
  readonly noeuds: Readonly<Record<string, { readonly couche: string; readonly depend: readonly string[] }>>;
  readonly ordre: readonly string[];
}

/** Décisions MOA (sans source dans le TDR) : écrites ici, listées dans docs/suivi/coordination.md. */
/** Une étape non verte après ce délai est relancée. */
export const DELAI_SONDE_MS = 10 * 60_000;
/** Période d'interrogation des sondes et de l'énergie. */
export const PAS_MS = 5_000;
/** AUT-07 : cibles par classe (TDR §8.5, E-06 pt 3). */
export const CIBLE_PARTIELLE_MS = 30 * 60_000;
export const CIBLE_TOTALE_MS = DEMARRAGE_A_FROID_MS; // 60 min
export const CIBLE_POURCENT = 95;

/** Ordre topologique ; lève une erreur si cycle ou dépendance inconnue (AUT-02, TST-31). */
export function ordreTopologique(g: GrapheDemarrage['noeuds']): string[] {
  const etat = new Map<string, 'encours' | 'fait'>();
  const ordre: string[] = [];
  const visiter = (n: string, chemin: string[]): void => {
    const x = g[n];
    if (x === undefined) throw new Error(`dépendance inconnue : ${n}`);
    if (etat.get(n) === 'fait') return;
    if (etat.get(n) === 'encours') throw new Error(`cycle : ${[...chemin, n].join(' → ')}`);
    etat.set(n, 'encours');
    for (const d of x.depend) visiter(d, [...chemin, n]);
    etat.set(n, 'fait');
    ordre.push(n);
  };
  for (const n of Object.keys(g)) visiter(n, []);
  return ordre;
}

const classeDeEtape = (etape: string): ClasseApp | null => {
  const m = /^applications\.(or|argent|bronze|statique)$/.exec(etape);
  return (m?.[1] as ClasseApp | undefined) ?? null;
};

// ─── Verdict AUT-07 ─────────────────────────────────────────────────────────────────────────────────────────────

export interface TraceUnite {
  readonly etape: string;
  readonly unite: string;
  readonly classe: ClasseApp | null;
  /** Écart entre le chronomètre et la mise en service ; null si jamais en service. */
  readonly enServiceApresMs: number | null;
}
export interface VerdictCibles {
  readonly ok: boolean;
  readonly motifs: readonly string[];
  readonly parClasse: Readonly<Record<string, { total: number; en30: number; en60: number }>>;
  readonly planDeControleMs: number | null;
}

/**
 * AUT-07 / E-06 pt 3 : « en service » = sonde verte. Par classe : 95 % au plus tard à 30 min (100 % pour Or, qui n'a pas le droit à
 * l'exception), toutes à 60 min. Le plan de contrôle compte dans les 30 premières minutes. Une application jamais en service est
 * hors cible. Une classe vide n'a pas de cible.
 */
export function verdictCibles(traces: readonly TraceUnite[]): VerdictCibles {
  const motifs: string[] = [];
  const parClasse: Record<string, { total: number; en30: number; en60: number }> = {};
  for (const classe of CLASSES) {
    const apps = traces.filter((t) => t.classe === classe && t.unite !== '');
    if (apps.length === 0) continue;
    const en30 = apps.filter((t) => t.enServiceApresMs !== null && t.enServiceApresMs <= CIBLE_PARTIELLE_MS).length;
    const en60 = apps.filter((t) => t.enServiceApresMs !== null && t.enServiceApresMs <= CIBLE_TOTALE_MS).length;
    parClasse[classe] = { total: apps.length, en30, en60 };
    const requis = classe === 'or' ? 100 : CIBLE_POURCENT;
    if ((en30 * 100) / apps.length < requis)
      motifs.push(`${classe.toUpperCase()}_${String(requis)}_POURCENT_EN_30_MIN`);
    if (en60 < apps.length) motifs.push(`${classe.toUpperCase()}_TOUTES_EN_60_MIN`);
  }
  const pc = traces.find((t) => t.etape === 'plan-de-controle' && t.unite === '');
  const planDeControleMs = pc?.enServiceApresMs ?? null;
  if (planDeControleMs === null || planDeControleMs > CIBLE_PARTIELLE_MS) motifs.push('PLAN_DE_CONTROLE_EN_30_MIN');
  return { ok: motifs.length === 0, motifs, parClasse, planDeControleMs };
}

// ─── Moteur ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface PortesDemarrage {
  /** Millisecondes (monotone ou murale) ; injectée : les essais n'attendent pas réellement. */
  horloge(): number;
  pause(ms: number): Promise<void>;
  /** Niveau de délestage lu sur la batterie : 0 = au-dessus du seuil d'INF-10, 1 = charges non prioritaires bridées, 2 = arrêt. */
  niveauEnergie(): Promise<Niveau>;
  /** Machines à mettre sous tension pour cette étape (vide : aucune). Une machine déjà alimentée n'est pas rallumée. */
  noeudsDe(etape: string): readonly string[];
  alimenter(noeud: string): Promise<void>;
  /** Lance l'étape (service). Peut être sans effet quand la mise sous tension suffit. */
  demarrer(etape: string): Promise<void>;
  /** Relance pure d'une étape ou d'une application (E-05 pt 4 : jamais une autre action). */
  relancer(etape: string, unite: string): Promise<void>;
  /** Sonde de disponibilité de l'étape (ou de l'application `unite`) : verte vue depuis le réseau local (E-06 pt 3). */
  enService(etape: string, unite: string): Promise<boolean>;
  /** Applications d'une classe (étapes `applications.<classe>`). */
  applications(classe: ClasseApp): Promise<readonly string[]>;
  /** AUT-06 : une application prioritaire (Or, ou configurée telle) démarre dès l'arrêt levé ; les autres au niveau 0. */
  prioritaire(classe: ClasseApp): boolean;
  /** Arrêt demandé par l'appelant (essais, extinction du service) ; jamais une réponse à une panne. */
  arret?(): boolean;
}

export interface OptionsDemarrage {
  readonly region: string;
  readonly auteur: string;
  readonly graphe: GrapheDemarrage;
  readonly emettre: Deps['emettre'];
}

type EtatEtape = 'attente' | 'en_cours' | 'en_service' | 'echec' | 'bloque';
export interface BilanDemarrage {
  readonly cycle: string | null;
  readonly refus: readonly string[];
  readonly etapes: Readonly<Record<string, EtatEtape>>;
  readonly debutMs: number | null;
  readonly miseSousTension: readonly { noeud: string; ms: number }[];
  readonly verdict: VerdictCibles | null;
  readonly actionManuelleRequise: boolean;
}

interface Suivi {
  etat: EtatEtape;
  demarreMs: number | null;
  derniereMs: number | null;
  tentatives: number;
}

/**
 * Déroule UN démarrage à froid jusqu'à ce que toutes les étapes soient terminées (en service, en échec ou bloquées), que les 60
 * minutes du régime soient écoulées, ou que l'arrêt soit demandé. Les écritures (cycle, traces) sont faites au fil de l'eau.
 */
export async function demarrerAFroid(pool: pg.Pool, p: PortesDemarrage, o: OptionsDemarrage): Promise<BilanDemarrage> {
  const refus: string[] = [];
  const config = await chargerConfiguration(pool);
  if (config === null) refus.push('CONFIGURATION_ABSENTE');
  else refus.push(...verifierConfiguration(config));
  try {
    ordreTopologique(o.graphe.noeuds);
  } catch (e) {
    refus.push(`GRAPHE_INVALIDE:${e instanceof Error ? e.message : String(e)}`);
  }
  if (refus.length > 0 || config === null) {
    // Échec fermé : rien n'est mis sous tension sans délai d'étalement valide (AUT-06).
    return {
      cycle: null,
      refus,
      etapes: {},
      debutMs: null,
      miseSousTension: [],
      verdict: null,
      actionManuelleRequise: true,
    };
  }
  const delai = config.delaiDemarrageMs;
  const ordre = ordreTopologique(o.graphe.noeuds);
  const suivi = new Map<string, Suivi>(
    ordre.map((e) => [e, { etat: 'attente', demarreMs: null, derniereMs: null, tentatives: 0 }]),
  );
  const unites = new Map<string, Map<string, Suivi>>();
  const alimentes: { noeud: string; ms: number }[] = [];
  const dejaAlimentes = new Set<string>();
  let derniereAlimentation: number | null = null;
  let debutMs: number | null = null;
  const dateDe = (ms: number): Date => new Date(ms);
  const deps: Deps = { horloge: () => dateDe(p.horloge()), emettre: o.emettre };

  const cycle = await transaction(pool, async (c) => {
    // Un cycle resté ouvert (arrêt brutal du processus pendant le démarrage) est clos en échec : le nouveau le remplace.
    await c.query(
      `UPDATE demarrage_froid_cycles SET etat = 'ECHEC', fin = $2, verdict = '{"interrompu":true}'::jsonb
        WHERE region = $1 AND etat = 'EN_COURS'`,
      [o.region, dateDe(p.horloge())],
    );
    const r = await c.query<{ id: string }>(
      'INSERT INTO demarrage_froid_cycles (region, ouvert_le) VALUES ($1, $2) RETURNING id',
      [o.region, dateDe(p.horloge())],
    );
    await auditer(c, { auteur: o.auteur, action: 'demarrage_froid.ouvert', ressource: `region/${o.region}` });
    return r.rows[0]?.id ?? '';
  });

  const trace = (
    etape: string,
    unite: string,
    classe: ClasseApp | null,
    s: Suivi,
    resultat: string,
  ): Promise<unknown> =>
    pool.query(
      `INSERT INTO demarrage_froid_traces (cycle, etape, unite, classe, demarre_le, tentatives, resultat)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (cycle, etape, unite) DO UPDATE SET tentatives = EXCLUDED.tentatives, resultat = EXCLUDED.resultat`,
      [cycle, etape, unite, classe, s.demarreMs === null ? null : dateDe(s.demarreMs), s.tentatives, resultat],
    );
  const servie = (etape: string, unite: string, ms: number): Promise<unknown> =>
    pool.query(
      `UPDATE demarrage_froid_traces SET en_service_le = $4, resultat = 'en_service'
        WHERE cycle = $1 AND etape = $2 AND unite = $3 AND en_service_le IS NULL`,
      [cycle, etape, unite, dateDe(ms)],
    );
  const termine = (s: Suivi): boolean => s.etat === 'en_service' || s.etat === 'echec' || s.etat === 'bloque';

  let boucle = true;
  while (boucle) {
    const maintenant = p.horloge();
    if (p.arret?.() === true) break;
    // Fin des 60 minutes de régime : tout ce qui n'est pas terminé est hors cible.
    if (debutMs !== null && maintenant - debutMs > CIBLE_TOTALE_MS) break;
    const niveau = await p.niveauEnergie();
    // E-06 pt 3 : le chronomètre part au passage au-dessus du seuil d'INF-10 (niveau 0) ; E-05 pt 4 : régime de démarrage à froid.
    if (debutMs === null && niveau === 0) {
      debutMs = maintenant;
      await signalerRetourEnergie(pool, o.region, o.auteur, deps);
      await pool.query('UPDATE demarrage_froid_cycles SET debut = $2 WHERE id = $1 AND debut IS NULL', [
        cycle,
        dateDe(maintenant),
      ]);
    }

    // 1. Étapes dont toutes les dépendances sont en service (ordre du graphe), si l'énergie le permet.
    for (const etape of ordre) {
      const s = suivi.get(etape);
      const def = o.graphe.noeuds[etape];
      if (s?.etat !== 'attente' || def === undefined) continue;
      const deps_ = def.depend.map((d) => suivi.get(d)?.etat);
      if (deps_.some((e) => e === 'echec' || e === 'bloque')) {
        s.etat = 'bloque';
        await trace(etape, '', classeDeEtape(etape), s, 'bloque');
        continue;
      }
      if (!deps_.every((e) => e === 'en_service')) continue;
      const classe = classeDeEtape(etape);
      // AUT-06 : rien ne démarre à l'arrêt ; une charge non prioritaire seulement au niveau 0.
      const permis =
        etape === 'energie' ? true : niveau === 2 ? false : classe === null || p.prioritaire(classe) || niveau === 0;
      if (!permis) continue;
      for (const n of p.noeudsDe(etape)) {
        if (dejaAlimentes.has(n)) continue;
        // AUT-06 : étalement ; l'horloge est relue après chaque pause (jamais deux alimentations à moins du délai).
        if (derniereAlimentation !== null) {
          const attente = derniereAlimentation + delai - p.horloge();
          if (attente > 0) await p.pause(attente);
        }
        const t = p.horloge();
        await p.alimenter(n);
        derniereAlimentation = t;
        dejaAlimentes.add(n);
        alimentes.push({ noeud: n, ms: t });
        await pool.query(
          `INSERT INTO demarrage_froid_traces (cycle, etape, unite, demarre_le, en_service_le, resultat)
           VALUES ($1, 'alimenter', $2, $3, $3, 'alimente')`,
          [cycle, n, dateDe(t)],
        );
      }
      s.etat = 'en_cours';
      s.demarreMs = s.derniereMs = p.horloge();
      await trace(etape, '', classe, s, 'en_cours');
      await p.demarrer(etape);
      if (classe !== null) {
        const m = new Map<string, Suivi>();
        for (const app of await p.applications(classe)) {
          const u: Suivi = { etat: 'en_cours', demarreMs: p.horloge(), derniereMs: p.horloge(), tentatives: 0 };
          m.set(app, u);
          await trace(etape, app, classe, u, 'en_cours');
        }
        unites.set(etape, m);
      }
    }

    // 2. Sondes : mise en service, relance au-delà du délai, échec à la troisième tentative.
    for (const etape of ordre) {
      const s = suivi.get(etape);
      if (s?.etat !== 'en_cours') continue;
      const classe = classeDeEtape(etape);
      if (classe === null) {
        await relancerOuServir(etape, '', s, classe);
      } else {
        const m = unites.get(etape) ?? new Map<string, Suivi>();
        for (const [app, u] of m) if (u.etat === 'en_cours') await relancerOuServir(etape, app, u, classe);
        if ([...m.values()].every(termine)) {
          // Une application en échec n'arrête pas les classes suivantes : elle est hors cible et escaladée.
          s.etat = 'en_service';
          s.derniereMs = p.horloge();
          await servie(etape, '', p.horloge());
        }
      }
    }

    boucle = ![...suivi.values()].every(termine);
    if (boucle) await p.pause(PAS_MS);
  }

  async function relancerOuServir(etape: string, unite: string, u: Suivi, classe: ClasseApp | null): Promise<void> {
    const ms = p.horloge();
    if (await p.enService(etape, unite).catch(() => false)) {
      u.etat = 'en_service';
      await servie(etape, unite, ms);
      return;
    }
    if (ms - (u.derniereMs ?? ms) < DELAI_SONDE_MS) return;
    if (u.tentatives + 1 >= TENTATIVES_MAX) {
      u.etat = 'echec';
      await trace(etape, unite, classe, u, 'echec');
      o.emettre(
        'alerte',
        `Démarrage à froid : ${etape}${unite === '' ? '' : `/${unite}`} n'est pas en service après ${String(TENTATIVES_MAX)} tentatives, escalade (AUT-07, OBS-01)`,
        { etape, unite, region: o.region },
      );
      return;
    }
    u.tentatives++;
    u.derniereMs = ms;
    await p.relancer(etape, unite);
    await trace(etape, unite, classe, u, 'en_cours');
  }

  // Étapes non atteintes (arrêt, fin des 60 min) : tracées comme bloquées.
  for (const [etape, s] of suivi) if (s.etat === 'attente') await trace(etape, '', classeDeEtape(etape), s, 'bloque');

  // Verdict : temps relatifs au chronomètre, relus de la base (la trace fait foi, pas la mémoire du moteur).
  const lignes = await pool.query<{
    etape: string;
    unite: string;
    classe: ClasseApp | null;
    ecart: string | null;
  }>(
    `SELECT t.etape, t.unite, t.classe,
            CASE WHEN t.en_service_le IS NULL OR c.debut IS NULL THEN NULL
                 ELSE (EXTRACT(EPOCH FROM (t.en_service_le - c.debut)) * 1000)::bigint::text END AS ecart
       FROM demarrage_froid_traces t JOIN demarrage_froid_cycles c ON c.id = t.cycle
      WHERE t.cycle = $1 AND t.etape <> 'alimenter'`,
    [cycle],
  );
  const verdict = verdictCibles(
    lignes.rows.map((l) => ({
      etape: l.etape,
      unite: l.unite,
      classe: l.classe,
      enServiceApresMs: l.ecart === null ? null : Number(l.ecart),
    })),
  );
  const echec = [...suivi.values()].some((s) => s.etat === 'echec' || s.etat === 'bloque' || s.etat === 'attente');
  const unitesEnEchec = [...unites.values()].some((m) => [...m.values()].some((u) => u.etat === 'echec'));
  const ok = verdict.ok && !echec && !unitesEnEchec && debutMs !== null;
  await transaction(pool, async (c) => {
    await c.query(`UPDATE demarrage_froid_cycles SET etat = $2, fin = $3, verdict = $4::jsonb WHERE id = $1`, [
      cycle,
      ok ? 'TERMINE' : 'ECHEC',
      dateDe(p.horloge()),
      JSON.stringify(verdict),
    ]);
    await auditer(c, {
      auteur: o.auteur,
      action: ok ? 'demarrage_froid.termine' : 'demarrage_froid.echec',
      ressource: `region/${o.region}`,
      apres: { motifs: verdict.motifs },
    });
  });
  if (!ok)
    o.emettre(
      'critique',
      `Démarrage à froid hors cible (AUT-07) : ${verdict.motifs.join(', ') || 'étapes non terminées'}`,
      {
        region: o.region,
      },
    );
  return {
    cycle,
    refus,
    etapes: Object.fromEntries([...suivi].map(([k, s]) => [k, s.etat])),
    debutMs,
    miseSousTension: alimentes,
    verdict,
    actionManuelleRequise: echec || unitesEnEchec,
  };
}

export interface ResumeCycle {
  readonly id: string;
  readonly region: string;
  readonly etat: 'EN_COURS' | 'TERMINE' | 'ECHEC';
  readonly debut: string | null;
  readonly fin: string | null;
  readonly verdict: VerdictCibles | { interrompu: true } | null;
  readonly etapes: readonly { etape: string; unite: string; resultat: string; tentatives: number }[];
}

/** Lecture seule du dernier cycle d'une région (panneau, GET à câbler) : état, verdict d'AUT-07 et trace par étape. */
export async function lireDernierCycle(pool: pg.Pool, region: string): Promise<ResumeCycle | null> {
  const c = await pool.query<{
    id: string;
    region: string;
    etat: ResumeCycle['etat'];
    debut: Date | null;
    fin: Date | null;
    verdict: ResumeCycle['verdict'];
  }>(
    'SELECT id, region, etat, debut, fin, verdict FROM demarrage_froid_cycles WHERE region = $1 ORDER BY ouvert_le DESC, id DESC LIMIT 1',
    [region],
  );
  const l = c.rows[0];
  if (l === undefined) return null;
  const t = await pool.query<{ etape: string; unite: string; resultat: string; tentatives: number }>(
    'SELECT etape, unite, resultat, tentatives FROM demarrage_froid_traces WHERE cycle = $1 ORDER BY demarre_le NULLS LAST, etape, unite',
    [l.id],
  );
  return {
    id: l.id,
    region: l.region,
    etat: l.etat,
    debut: l.debut?.toISOString() ?? null,
    fin: l.fin?.toISOString() ?? null,
    verdict: l.verdict,
    etapes: t.rows,
  };
}
