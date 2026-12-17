import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';
import type pg from 'pg';
import { espaceDe } from './deploiement.js';

/**
 * ADM-09 — consommation par locataire : mémoire, processeur, stockage, trafic. Chaque mesure vient d'une SOURCE
 * réelle, nommée, et s'inscrit en ajout seul dans `mesures_consommation` (migration 0037) : période, source,
 * valeur, unité. FIN-02 lit ce registre et rien d'autre (INV-05). Aucune valeur n'est estimée ni simulée : une
 * source absente ne produit AUCUNE ligne (jamais un zéro inventé).
 *
 * Sources :
 *  - mémoire, processeur : API metrics.k8s.io (metrics-server), somme des pods de l'espace de chaque application ;
 *    mémoire = mémoire de travail (working set) en octets ; processeur = millicœurs moyens sur la fenêtre de mesure
 *    de la source (15 s), arrondis au millicœur le plus proche.
 *  - stockage : registre d'usage du stockage d'objets (DAT-12), octets des réservations CONFIRMÉES (objets
 *    effectivement déposés) ; les réservations en cours ne sont pas facturées.
 *  - trafic : journal d'accès JSON des passerelles (PKI-08) — octets de CORPS de requête (`bytes_read`) et de
 *    réponse (`size`) de chaque requête de la fenêtre, attribués par nom de site. Les en-têtes, le handshake TLS et
 *    les requêtes dont l'hôte n'est celui d'aucune application ne sont pas comptés (ces dernières sont dénombrées
 *    dans `detail.non_attribuees`).
 * Rattachement à un intervalle (lecture, export, relevé) : une mesure appartient à ]début, fin] par la FIN de sa
 * période (`periode_fin`) : une fenêtre de trafic [d, f) se lit donc avec la même borne f, et une mesure qui
 * s'achève exactement à `début` appartient à l'intervalle précédent. Des intervalles contigus se partagent donc les mesures sans en compter une deux fois ;
 * `lireMesures` et `releveConsommation` appliquent la même règle (`DANS_INTERVALLE`).
 * Trafic : les fenêtres lues dans le journal ne se chevauchent JAMAIS (une fenêtre qui en recoupe une autre déjà
 * mesurée est refusée : les mêmes lignes seraient comptées deux fois) ; seul le rejeu EXACT d'une fenêtre est admis
 * (sans effet : clé unique). Limites connues : (1) la vérification est faite avant l'écriture, sans verrou propre : la
 * collecte de fond la rend exclusive par un verrou consultatif (consommation-fond.ts), un appel manuel concurrent ne
 * l'est pas ; (2) une fenêtre court de la fin de la précédente à « maintenant − grâce » : après une période sans
 * aucune ligne (donc sans mesure), elle couvre aussi cette période calme, et une fenêtre qui enjambe la borne d'un
 * intervalle de facturation est rattachée à l'intervalle où elle se termine (écart au plus d'une période de collecte).
 * NON MESURÉ (non vérifié) : volumes persistants (kubelet), stockage des bases de données, sortie réseau des pods
 * (vue de la passerelle seulement : le trafic d'un site ne passant pas par une passerelle n'est pas vu).
 */

export interface PodMetrique {
  readonly nom: string;
  /** Instant de la mesure et largeur de la fenêtre que la source déclare. */
  readonly horodatage: Date;
  readonly fenetreS: number;
  readonly memoireOctets: number;
  readonly processeurCoeurs: number;
}
export interface PorteMetriques {
  /** Pods de l'espace de noms avec leur consommation ; liste vide si aucun pod ne tourne. */
  podsDeLEspace(espace: string): Promise<PodMetrique[]>;
}

export type Grandeur = 'memoire' | 'processeur' | 'stockage' | 'trafic';
export const SOURCE_METRIQUES = 'metrics.k8s.io';
export const SOURCE_STOCKAGE = 'registre-usage';
export const SOURCE_TRAFIC = 'journal-passerelle';

const ETATS_AVEC_ESPACE = [
  'PROVISIONNEMENT',
  'EN_SERVICE',
  'DEGRADEE',
  'ARRETEE',
  'DESACTIVEE',
  'SUSPENDUE',
  'MISE_A_JOUR',
  'RETOUR_ARRIERE',
];

async function inscrire(
  pool: pg.Pool,
  m: {
    organisation: string;
    application: string;
    grandeur: Grandeur;
    valeur: number;
    debut: Date;
    fin: Date;
    source: string;
    detail?: Record<string, unknown>;
  },
): Promise<boolean> {
  const unite = m.grandeur === 'processeur' ? 'millicoeur' : 'octet';
  const r = await pool.query(
    `INSERT INTO mesures_consommation (organisation_id, application, grandeur, unite, valeur, periode_debut, periode_fin, source, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (organisation_id, application, grandeur, source, periode_debut, periode_fin) DO NOTHING`,
    [
      m.organisation,
      m.application,
      m.grandeur,
      unite,
      Math.round(m.valeur),
      m.debut,
      m.fin,
      m.source,
      JSON.stringify(m.detail ?? {}),
    ],
  );
  return r.rowCount === 1;
}

/**
 * Mémoire et processeur : une ligne de chaque par application, sur la fenêtre que la source déclare. Une application
 * sans pod (arrêtée, suspendue) consomme 0 : la source répond « aucun pod », ce qui est une mesure. Une source en
 * panne lève l'erreur : rien n'est inscrit pour cette application.
 */
export async function collecterMemoireProcesseur(
  pool: pg.Pool,
  metriques: PorteMetriques,
  maintenant: () => Date = () => new Date(),
): Promise<number> {
  const apps = await pool.query<{ organisation_id: string; nom: string; identifiant_technique: string }>(
    'SELECT organisation_id, nom, identifiant_technique FROM applications WHERE etat = ANY($1::text[]) ORDER BY id',
    [ETATS_AVEC_ESPACE],
  );
  let ecrites = 0;
  for (const a of apps.rows) {
    const pods = await metriques.podsDeLEspace(espaceDe(a.identifiant_technique));
    const t = maintenant();
    const fin = pods.reduce((p, x) => (x.horodatage > p ? x.horodatage : p), pods[0]?.horodatage ?? t);
    const fenetre = Math.max(0, ...pods.map((p) => p.fenetreS));
    const debut = new Date(fin.getTime() - fenetre * 1000);
    const base = {
      organisation: a.organisation_id,
      application: a.nom,
      debut,
      fin,
      source: SOURCE_METRIQUES,
      detail: { pods: pods.length },
    };
    const memoire = pods.reduce((s, p) => s + p.memoireOctets, 0);
    const millicoeurs = pods.reduce((s, p) => s + p.processeurCoeurs, 0) * 1000;
    if (await inscrire(pool, { ...base, grandeur: 'memoire', valeur: memoire })) ecrites++;
    if (await inscrire(pool, { ...base, grandeur: 'processeur', valeur: millicoeurs })) ecrites++;
  }
  return ecrites;
}

/**
 * Stockage : octets des réservations confirmées du registre d'usage (DAT-12), par application, à l'instant donné.
 *
 * UNE SEULE CLÉ d'application dans ce registre (INV-05, FIN-02) : le NOM de l'application, celui que portent la
 * mémoire, le processeur et le trafic. Le registre d'usage du stockage, lui, désigne l'application par son identifiant
 * technique (c'est aussi le nom de ses compartiments) ; la traduction se fait ICI, en un seul endroit, par
 * jointure sur l'organisation et l'identifiant technique. Une réservation dont l'application n'a plus de ligne
 * (impossible par les routes) garde sa clé d'origine plutôt que de disparaître du relevé.
 */
export async function collecterStockage(pool: pg.Pool, maintenant: () => Date = () => new Date()): Promise<number> {
  const t = maintenant();
  const r = await pool.query<{ organisation_id: string; application: string; octets: string; objets: string }>(
    `SELECT s.organisation_id, coalesce(a.nom, s.application) AS application,
            sum(s.octets)::text AS octets, count(*)::text AS objets
       FROM reservations_stockage s
       LEFT JOIN applications a ON a.organisation_id = s.organisation_id AND a.identifiant_technique = s.application
      WHERE s.etat = 'CONFIRMEE' GROUP BY s.organisation_id, coalesce(a.nom, s.application) ORDER BY 1, 2`,
  );
  let ecrites = 0;
  for (const l of r.rows)
    if (
      await inscrire(pool, {
        organisation: l.organisation_id,
        application: l.application,
        grandeur: 'stockage',
        valeur: Number(l.octets),
        debut: t,
        fin: t,
        source: SOURCE_STOCKAGE,
        detail: { objets: Number(l.objets) },
      })
    )
      ecrites++;
  return ecrites;
}

/* ───────────────────────────── Trafic : journal d'accès des passerelles ───────────────────────────── */

export interface LigneAcces {
  /** Secondes depuis l'époque (le champ `ts` de Caddy). */
  readonly ts: number;
  readonly hote: string;
  readonly octetsEntrants: number;
  readonly octetsSortants: number;
}

/** Une ligne du journal JSON de Caddy ; `null` si ce n'est pas une ligne d'accès lisible. */
export function analyserLigneAcces(ligne: string): LigneAcces | null {
  let j: unknown;
  try {
    j = JSON.parse(ligne);
  } catch {
    return null;
  }
  if (typeof j !== 'object' || j === null) return null;
  const o = j as { ts?: unknown; size?: unknown; bytes_read?: unknown; request?: { host?: unknown } };
  const hote = o.request?.host;
  if (typeof o.ts !== 'number' || typeof hote !== 'string' || typeof o.size !== 'number') return null;
  const lus = typeof o.bytes_read === 'number' ? o.bytes_read : 0;
  if (!(o.size >= 0) || !(lus >= 0)) return null;
  return {
    ts: o.ts,
    // L'hôte peut porter un port ; le nom d'un site n'en porte jamais.
    hote: hote.toLowerCase().replace(/:\d{1,5}$/, ''),
    octetsEntrants: lus,
    octetsSortants: o.size,
  };
}

/** Écart d'horloge toléré entre l'écrivain du journal et ce processus (volume partagé entre nœuds). */
const MARGE_HORLOGE_MS = 60_000;

/**
 * Lignes du journal d'un dossier : `acces.log` et ses fichiers de rotation, en clair (`acces-*.log`) ou compressés
 * (`acces-*.log.gz`, ce que Caddy produit à la rotation). `depuis` : un fichier dont la dernière écriture précède
 * cet instant ne peut contenir aucune ligne de la fenêtre, il n'est pas lu (la rotation date l'archive de l'instant
 * de la rotation, qui suit sa dernière ligne). Sans `depuis`, tous les fichiers sont lus.
 */
export async function* lignesDuJournal(dossier: string, depuis?: Date): AsyncGenerator<string> {
  const fichiers = (await readdir(dossier)).filter((f) => /^acces.*\.log(\.gz)?$/.test(f)).sort();
  for (const f of fichiers) {
    const chemin = join(dossier, f);
    // Un fichier purgé entre la liste et la lecture (PKI-08) n'existe plus : il n'a plus de ligne à compter.
    let derniere: number;
    try {
      derniere = (await stat(chemin)).mtimeMs;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw e;
    }
    if (depuis !== undefined && derniere < depuis.getTime() - MARGE_HORLOGE_MS) continue;
    // `pipeline` propage aussi une erreur de lecture du fichier au flux décompressé (rien ne reste en suspens).
    const flux = f.endsWith('.gz')
      ? pipeline(createReadStream(chemin), createGunzip(), () => undefined)
      : createReadStream(chemin);
    for await (const l of createInterface({ input: flux, crlfDelay: Infinity })) if (l.trim() !== '') yield l;
  }
}

export interface BilanTrafic {
  readonly lignes: number;
  readonly illisibles: number;
  readonly nonAttribuees: number;
  readonly ecrites: number;
}

/**
 * Trafic de la période [debut, fin) : octets de corps échangés, par application (donc par locataire), d'après le
 * nom du site. L'attribution suit le registre des routes (INV-05) ; un hôte inconnu n'est attribué à personne.
 */
export async function collecterTrafic(
  pool: pg.Pool,
  lignes: AsyncIterable<string> | Iterable<string>,
  debut: Date,
  fin: Date,
): Promise<BilanTrafic> {
  if (!(debut.getTime() < fin.getTime())) throw new Error('fenêtre de trafic vide ou inversée');
  // Aucune ligne du journal ne doit être comptée deux fois : refuse une fenêtre qui en recoupe une autre.
  const recoupe = await pool.query(
    `SELECT 1 FROM mesures_consommation
      WHERE grandeur = 'trafic' AND source = $1 AND periode_debut < $3 AND periode_fin > $2
        AND NOT (periode_debut = $2 AND periode_fin = $3) LIMIT 1`,
    [SOURCE_TRAFIC, debut, fin],
  );
  if ((recoupe.rowCount ?? 0) > 0)
    throw new Error('fenêtre de trafic : recoupe une fenêtre déjà mesurée (double comptage refusé)');
  const routes = await pool.query<{ nom_complet: string; organisation_id: string; nom: string }>(
    `SELECT ra.nom_complet, a.organisation_id, a.nom FROM routes_application ra JOIN applications a ON a.id = ra.application_id`,
  );
  const parNom = new Map(routes.rows.map((r) => [r.nom_complet, r]));
  const cumul = new Map<string, { organisation: string; application: string; req: number; ent: number; sor: number }>();
  let total = 0;
  let illisibles = 0;
  let nonAttribuees = 0;
  const [d, f] = [debut.getTime() / 1000, fin.getTime() / 1000];
  for await (const brute of lignes) {
    const l = analyserLigneAcces(brute);
    if (l === null) {
      illisibles++;
      continue;
    }
    if (l.ts < d || l.ts >= f) continue;
    total++;
    const r = parNom.get(l.hote);
    if (r === undefined) {
      nonAttribuees++;
      continue;
    }
    const cle = `${r.organisation_id}/${r.nom}`;
    const c = cumul.get(cle) ?? { organisation: r.organisation_id, application: r.nom, req: 0, ent: 0, sor: 0 };
    c.req++;
    c.ent += l.octetsEntrants;
    c.sor += l.octetsSortants;
    cumul.set(cle, c);
  }
  let ecrites = 0;
  for (const c of cumul.values())
    if (
      await inscrire(pool, {
        organisation: c.organisation,
        application: c.application,
        grandeur: 'trafic',
        valeur: c.ent + c.sor,
        debut,
        fin,
        source: SOURCE_TRAFIC,
        detail: { requetes: c.req, octets_entrants: c.ent, octets_sortants: c.sor, non_attribuees: nonAttribuees },
      })
    )
      ecrites++;
  return { lignes: total, illisibles, nonAttribuees, ecrites };
}

/* ───────────────────────────── Lecture, export, relevé pour la facturation ───────────────────────────── */

export interface Mesure {
  readonly application: string;
  readonly grandeur: Grandeur;
  readonly unite: 'octet' | 'millicoeur';
  readonly valeur: number;
  readonly periodeDebut: Date;
  readonly periodeFin: Date;
  readonly source: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

/** Règle unique d'appartenance à l'intervalle ]$2, $3] : la FIN de la période de la mesure. */
const DANS_INTERVALLE = 'periode_fin > $2 AND periode_fin <= $3';

/** Fin de la dernière fenêtre de trafic mesurée (toutes organisations : le journal est commun), ou `null`. */
export async function derniereFinTrafic(pool: pg.Pool): Promise<Date | null> {
  const r = await pool.query<{ fin: Date | null }>(
    "SELECT max(periode_fin) AS fin FROM mesures_consommation WHERE grandeur = 'trafic' AND source = $1",
    [SOURCE_TRAFIC],
  );
  return r.rows[0]?.fin ?? null;
}

/**
 * Mesures d'UN locataire de l'intervalle ]debut, fin] (règle `DANS_INTERVALLE`) : jamais celles d'un autre.
 * `limite` : nombre maximal de lignes ; au-delà, rend `limite + 1` lignes pour que l'appelant le détecte.
 */
export async function lireMesures(
  pool: pg.Pool,
  organisationId: string,
  debut: Date,
  fin: Date,
  limite?: number,
): Promise<Mesure[]> {
  const r = await pool.query<{
    application: string;
    grandeur: Grandeur;
    unite: 'octet' | 'millicoeur';
    valeur: string;
    periode_debut: Date;
    periode_fin: Date;
    source: string;
    detail: Record<string, unknown>;
  }>(
    `SELECT application, grandeur, unite, valeur::text, periode_debut, periode_fin, source, detail
       FROM mesures_consommation
      WHERE organisation_id = $1 AND ${DANS_INTERVALLE}
      ORDER BY periode_fin, application, grandeur, source${limite === undefined ? '' : ' LIMIT $4'}`,
    limite === undefined ? [organisationId, debut, fin] : [organisationId, debut, fin, limite + 1],
  );
  return r.rows.map((l) => ({
    application: l.application,
    grandeur: l.grandeur,
    unite: l.unite,
    valeur: Number(l.valeur),
    periodeDebut: l.periode_debut,
    periodeFin: l.periode_fin,
    source: l.source,
    detail: l.detail,
  }));
}

const CHAMPS_CSV = ['periode_debut', 'periode_fin', 'application', 'grandeur', 'unite', 'valeur', 'source'] as const;
const csv = (v: string): string => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);

/** Export CSV (RFC 4180, fin de ligne CRLF) : une ligne par mesure, dates en ISO 8601 UTC. */
export function exporterCsv(mesures: readonly Mesure[]): string {
  const lignes = mesures.map((m) =>
    [
      m.periodeDebut.toISOString(),
      m.periodeFin.toISOString(),
      m.application,
      m.grandeur,
      m.unite,
      String(m.valeur),
      m.source,
    ]
      .map(csv)
      .join(','),
  );
  return `${[CHAMPS_CSV.join(','), ...lignes].join('\r\n')}\r\n`;
}

/** Export JSON : mêmes champs que le CSV, plus le détail de la source. */
export function exporterJson(organisationId: string, mesures: readonly Mesure[]): string {
  return JSON.stringify({
    organisation: organisationId,
    mesures: mesures.map((m) => ({
      periodeDebut: m.periodeDebut.toISOString(),
      periodeFin: m.periodeFin.toISOString(),
      application: m.application,
      grandeur: m.grandeur,
      unite: m.unite,
      valeur: m.valeur,
      source: m.source,
      detail: m.detail,
    })),
  });
}

export interface LigneReleve {
  readonly application: string;
  readonly grandeur: Grandeur;
  readonly unite: 'octet' | 'millicoeur';
  readonly echantillons: number;
  /** Trafic : somme des octets de la période. Autres grandeurs : somme des échantillons (sans signification seule). */
  readonly somme: number;
  readonly moyenne: number;
  readonly maximum: number;
}

/**
 * Relevé d'usage d'un locataire sur [debut, fin] pour la facturation (FIN-02) : par application et grandeur, la
 * somme (trafic), la moyenne et le maximum (mémoire, processeur, stockage) des mesures du registre. La tarification
 * (T5-06) n'est pas ici : ce relevé ne dit que ce qui a été mesuré.
 */
export async function releveConsommation(
  pool: pg.Pool,
  organisationId: string,
  debut: Date,
  fin: Date,
): Promise<LigneReleve[]> {
  const r = await pool.query<{
    application: string;
    grandeur: Grandeur;
    unite: 'octet' | 'millicoeur';
    n: string;
    somme: string;
    moyenne: string;
    maximum: string;
  }>(
    `SELECT application, grandeur, unite, count(*)::text AS n, sum(valeur)::text AS somme,
            round(avg(valeur))::text AS moyenne, max(valeur)::text AS maximum
       FROM mesures_consommation
      WHERE organisation_id = $1 AND ${DANS_INTERVALLE}
      GROUP BY application, grandeur, unite ORDER BY application, grandeur`,
    [organisationId, debut, fin],
  );
  return r.rows.map((l) => ({
    application: l.application,
    grandeur: l.grandeur,
    unite: l.unite,
    echantillons: Number(l.n),
    somme: Number(l.somme),
    moyenne: Number(l.moyenne),
    maximum: Number(l.maximum),
  }));
}
