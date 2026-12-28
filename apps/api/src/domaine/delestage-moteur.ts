/**
 * INF-10, AUT-06 (T3-07) : moteur de délestage. Lit la charge de la batterie (porte injectée), applique la politique
 * (delestage.ts) sur l'ordre et la configuration lus en base, enregistre chaque geste dans le journal d'audit en ajout
 * seul. Les gestes réels (arrêter / démarrer un service ou une charge) passent par `ActionsDelestage` : un arrêt n'efface
 * aucune donnée. Sans lecture de charge valide, le moteur n'agit pas (sûreté) et l'écrit au journal. Un ordre incohérent
 * est refusé en entier avant tout geste.
 */
import type pg from 'pg';
import {
  aArreter,
  niveauCible,
  ordreReprise,
  peutRedemarrer,
  verifierConfiguration,
  verifierOrdre,
  type CategorieDelestage,
  type ConfigurationDelestage,
  type Niveau,
  type ServiceDelestage,
} from './delestage.js';
import type { ClasseService } from './classes-service.js';

export interface ActionsDelestage {
  /** Arrête proprement le service (ou suspend la charge) : ne supprime aucune donnée. */
  arreter(s: ServiceDelestage): Promise<void>;
  demarrer(s: ServiceDelestage): Promise<void>;
}
export interface PortesDelestage {
  /** Charge de la batterie en pourcent (0-100) ; rejette si illisible. */
  lireCharge(): Promise<number>;
  actions: ActionsDelestage;
  pause(ms: number): Promise<void>;
}
export interface BilanTour {
  charge: number | null;
  niveau: Niveau;
  arretes: string[];
  repris: string[];
  differes: string[];
  refus: string[];
}

interface LigneOrdre {
  service: string;
  categorie: CategorieDelestage;
  classe: ClasseService | null;
  prioritaire: boolean;
  rang: number;
  noeud: string;
  depend_de: string[];
}

export async function chargerOrdre(pool: pg.Pool): Promise<ServiceDelestage[]> {
  const r = await pool.query<LigneOrdre>(
    'SELECT service, categorie, classe, prioritaire, rang, noeud, depend_de FROM delestage_ordre ORDER BY rang',
  );
  return r.rows.map((l) => ({
    service: l.service,
    categorie: l.categorie,
    classe: l.classe,
    prioritaire: l.prioritaire,
    rang: l.rang,
    noeud: l.noeud,
    dependDe: l.depend_de,
  }));
}

export async function chargerConfiguration(pool: pg.Pool): Promise<ConfigurationDelestage | null> {
  const r = await pool.query<{ r: string; a: string; h: string; d: number }>(
    `SELECT seuil_reduction_pourcent::text AS r, seuil_arret_pourcent::text AS a, hysteresis_pourcent::text AS h,
            delai_demarrage_secondes AS d FROM delestage_configuration WHERE id = 1`,
  );
  const l = r.rows[0];
  if (l === undefined) return null;
  return {
    seuilReduction: Number(l.r),
    seuilArret: Number(l.a),
    hysteresis: Number(l.h),
    delaiDemarrageMs: l.d * 1000,
  };
}

async function journaliser(
  pool: pg.Pool,
  evenement: string,
  service: string | null,
  charge: number | null,
  niveau: Niveau | null,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await pool.query(
    'INSERT INTO delestage_journal (evenement, service, charge_pourcent, niveau, detail) VALUES ($1, $2, $3, $4, $5)',
    [evenement, service, charge, niveau, JSON.stringify(detail)],
  );
}

async function arretsOuverts(pool: pg.Pool): Promise<{ service: string; niveau: number }[]> {
  const r = await pool.query<{ service: string; niveau: number }>(
    'SELECT service, niveau FROM delestage_arrets WHERE retabli_le IS NULL',
  );
  return r.rows;
}
/**
 * Niveau en vigueur d'après les arrêts ouverts. Le niveau enregistré d'un arrêt est celui auquel il a été posé et ne change
 * jamais : une fois les services prioritaires repris (niveau 2 quitté), les non prioritaires restent arrêtés « au niveau 2 »
 * sans que ce niveau soit encore en vigueur. Le niveau 2 n'est donc en vigueur que tant qu'un service PRIORITAIRE arrêté à ce
 * niveau reste à reprendre ; sinon l'hystérésis du niveau 2 (seuil d'arrêt + marge) rouvrirait un arrêt ordonné dès que la
 * charge repasse sous cette marge, alors qu'elle est restée au-dessus du seuil d'arrêt (arrêt/redémarrage en rafale).
 */
const niveauDe = (a: readonly { service: string; niveau: number }[], ordre: readonly ServiceDelestage[]): Niveau => {
  const prioritaires = new Set(ordre.filter((s) => s.prioritaire).map((s) => s.service));
  return a.some((x) => x.niveau === 2 && prioritaires.has(x.service)) ? 2 : a.length > 0 ? 1 : 0;
};

/** Un tour du moteur : arrête dans l'ordre si la charge est sous un seuil, reprend (étalé) si elle est remontée. */
export async function tourDelestage(pool: pg.Pool, p: PortesDelestage): Promise<BilanTour> {
  const bilan: BilanTour = { charge: null, niveau: 0, arretes: [], repris: [], differes: [], refus: [] };
  const config = await chargerConfiguration(pool);
  if (config === null) {
    bilan.refus.push('CONFIGURATION_ABSENTE');
    await journaliser(pool, 'ORDRE_REFUSE', null, null, null, { motifs: bilan.refus });
    return bilan;
  }
  const ordre = await chargerOrdre(pool);
  const motifs = [...verifierConfiguration(config), ...verifierOrdre(ordre)];
  if (motifs.length > 0) {
    bilan.refus = motifs;
    await journaliser(pool, 'ORDRE_REFUSE', null, null, null, { motifs });
    return bilan;
  }
  let ouverts = await arretsOuverts(pool);
  bilan.niveau = niveauDe(ouverts, ordre);
  let charge: number;
  try {
    charge = await p.lireCharge();
    if (!Number.isFinite(charge) || charge < 0 || charge > 100) throw new RangeError('charge hors 0-100');
  } catch (e) {
    await journaliser(pool, 'CHARGE_ILLISIBLE', null, null, bilan.niveau, {
      erreur: String(e instanceof Error ? e.message : e),
    });
    return bilan;
  }
  bilan.charge = charge;
  const cible = niveauCible(charge, bilan.niveau, config);

  // Arrêt : dans l'ordre, un à un ; un échec interrompt la suite (jamais un service plus essentiel avant un moins essentiel).
  const arretes = new Set(ouverts.map((o) => o.service));
  for (const s of aArreter(ordre, arretes, cible)) {
    try {
      await p.actions.arreter(s);
    } catch (e) {
      await journaliser(pool, 'ARRET_ECHEC', s.service, charge, cible, {
        erreur: String(e instanceof Error ? e.message : e),
      });
      break;
    }
    await pool.query('INSERT INTO delestage_arrets (service, niveau, charge_pourcent) VALUES ($1, $2, $3)', [
      s.service,
      cible,
      charge,
    ]);
    await journaliser(pool, 'ARRET', s.service, charge, cible, {
      rang: s.rang,
      categorie: s.categorie,
      noeud: s.noeud,
    });
    arretes.add(s.service);
    bilan.arretes.push(s.service);
  }

  // Reprise : ordre inverse, démarrage ÉTALÉ (AUT-06), énergie relue avant chaque démarrage.
  if (cible < 2 && bilan.arretes.length === 0) {
    ouverts = await arretsOuverts(pool);
    const encore = new Set(ouverts.map((o) => o.service));
    let niveau = cible;
    let derniere = charge;
    let premier = true;
    for (const s of ordreReprise(ordre, encore)) {
      if (!peutRedemarrer(s, encore, niveau)) {
        bilan.differes.push(s.service);
        await journaliser(pool, 'REPRISE_DIFFEREE', s.service, derniere, niveau, { prioritaire: s.prioritaire });
        continue;
      }
      if (!premier) {
        await journaliser(pool, 'ETALEMENT', s.service, derniere, niveau, { delaiMs: config.delaiDemarrageMs });
        await p.pause(config.delaiDemarrageMs);
        // AUT-06 : conditionné à l'état de l'énergie, relu juste avant le démarrage.
        try {
          derniere = await p.lireCharge();
        } catch {
          bilan.differes.push(s.service);
          await journaliser(pool, 'CHARGE_ILLISIBLE', s.service, null, niveau);
          break;
        }
        niveau = niveauCible(derniere, niveau, config);
        if (!peutRedemarrer(s, encore, niveau)) {
          bilan.differes.push(s.service);
          await journaliser(pool, 'REPRISE_DIFFEREE', s.service, derniere, niveau, { prioritaire: s.prioritaire });
          // Énergie retombée sous l'arrêt : plus rien ne peut démarrer ; le tour suivant statuera.
          if (niveau === 2) break;
          continue;
        }
      }
      try {
        await p.actions.demarrer(s);
      } catch (e) {
        await journaliser(pool, 'REPRISE_ECHEC', s.service, derniere, niveau, {
          erreur: String(e instanceof Error ? e.message : e),
        });
        break;
      }
      await pool.query('UPDATE delestage_arrets SET retabli_le = now() WHERE service = $1 AND retabli_le IS NULL', [
        s.service,
      ]);
      await journaliser(pool, 'REPRISE', s.service, derniere, niveau, {
        rang: s.rang,
        categorie: s.categorie,
        noeud: s.noeud,
      });
      encore.delete(s.service);
      bilan.repris.push(s.service);
      premier = false;
    }
  }
  bilan.niveau = niveauDe(await arretsOuverts(pool), ordre);
  return bilan;
}
