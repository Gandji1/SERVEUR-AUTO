import type pg from 'pg';
import {
  ecritureAutorisee,
  evaluerIntegrite,
  lectureAutorisee,
  transiterReconstruction,
  type ConstatEtcd,
  type ConstatIntegrite,
  type EmpreinteElement,
  type EtatReconstruction,
  type EvenementReconstruction,
  type ResultatControle,
  type VerdictIntegrite,
} from '@souverainnet/contracts';
import { auditer, sceller, verifierChaine } from '../donnees/audit.js';
import { verifierAncre, type EntrepotAncre } from '../donnees/ancre-audit.js';
import { transaction } from '../donnees/base.js';
import type { DepotObjets } from './depot-medias.js';
import { ErreurMetier } from './erreurs.js';
import type { CibleRestauration, ElementRef, MoteurSauvegardes, NatureElement, SourceSujet } from './sauvegardes.js';
import { sha256 } from './sauvegardes-chiffrement.js';

/**
 * T3-09 — perte du quorum du plan de contrôle (CLU-22, TST-36, INV-04). Reconstruction depuis la dernière
 * sauvegarde, reprise en LECTURE SEULE, puis en ÉCRITURE seulement après vérification d'intégrité :
 *
 *  1. le catalogue des sauvegardes vit dans la base détruite : chaque sauvegarde du plan de contrôle dépose donc, hors
 *     de la grappe, un MANIFESTE (empreintes de chaque élément, tête scellée du journal d'audit) ;
 *  2. tout est lu, contrôlé (empreintes du chiffré et du clair) et déchiffré AVANT la première écriture (BAK-03) ;
 *  3. la base reconstruite démarre en LECTURE_SEULE : la base elle-même refuse toute entrée d'audit métier (migration
 *     0075) hors de l'état ECRITURE, donc toute écriture auditée du plan de contrôle ;
 *  4. le retour à l'écriture exige un verdict POSITIF et COMPLET (contracts/src/reconstruction-quorum.ts) : sceaux du
 *     journal, ancre hors site, empreintes de sauvegarde, comparaison au dernier état confirmé hors grappe, etcd si
 *     exigé. Un contrôle qui échoue, ou qui ne peut pas s'exécuter, laisse la base en lecture seule (échec fermé).
 *
 * Limite écrite (INV-04) : seul est comparé le dernier état CONFIRMÉ ANCRÉ hors site (ADM-06). Les entrées d'audit
 * postérieures au dernier ancrage ne sont retrouvées que par le rejeu des journaux (BAK-07, RPO 5 min, E-25) ; la
 * période d'ancrage borne donc ce que cette garde peut prouver.
 */

const CLE_MANIFESTE = (id: string): string => `sauvegardes/plateforme/controle/${id}/manifeste.json`;
const NATURES: readonly NatureElement[] = ['base-logique'];

export interface ElementManifeste {
  readonly nature: NatureElement;
  readonly nom: string;
  readonly cle_depot: string;
  readonly sha256_clair: string;
  readonly sha256_chiffre: string;
}
export interface ManifesteControle {
  readonly version: 1;
  readonly sauvegarde: string;
  readonly sujet: 'plateforme:controle';
  readonly genereLe: string;
  readonly tete: { readonly rang: number; readonly empreinte: string };
  readonly elements: readonly ElementManifeste[];
}

const HEX = /^[0-9a-f]{64}$/;

/** Lit et valide STRICTEMENT un manifeste (jamais une valeur supposée) ; sinon SANS manifeste exploitable. */
export function analyserManifeste(brut: string, sauvegarde: string): ManifesteControle {
  const refus = (m: string): never => {
    throw new ErreurMetier('RECONSTRUCTION_MANIFEST_INVALID', 422, `manifeste de sauvegarde invalide : ${m}`);
  };
  let v: unknown;
  try {
    v = JSON.parse(brut);
  } catch {
    return refus('JSON illisible');
  }
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  if (o['version'] !== 1 || o['sujet'] !== 'plateforme:controle' || o['sauvegarde'] !== sauvegarde)
    return refus('version, sujet ou identifiant inattendu');
  const tete = o['tete'] as { rang?: unknown; empreinte?: unknown } | undefined;
  if (
    typeof tete?.rang !== 'number' ||
    !Number.isInteger(tete.rang) ||
    tete.rang < 0 ||
    typeof tete.empreinte !== 'string' ||
    (tete.rang > 0 && !HEX.test(tete.empreinte))
  )
    return refus('tête du journal');
  const elements = o['elements'];
  if (!Array.isArray(elements) || elements.length === 0) return refus('aucun élément');
  for (const e of elements as Record<string, unknown>[]) {
    if (
      !NATURES.includes(e['nature'] as NatureElement) ||
      typeof e['nom'] !== 'string' ||
      typeof e['cle_depot'] !== 'string' ||
      !HEX.test(String(e['sha256_clair'])) ||
      !HEX.test(String(e['sha256_chiffre']))
    )
      return refus('élément');
  }
  return {
    version: 1,
    sauvegarde,
    sujet: 'plateforme:controle',
    genereLe: String(o['genereLe']),
    tete: { rang: tete.rang, empreinte: tete.empreinte },
    elements: elements as ElementManifeste[],
  };
}

export async function lireManifeste(depot: DepotObjets, sauvegarde: string): Promise<ManifesteControle> {
  const brut = await depot.lire(CLE_MANIFESTE(sauvegarde));
  if (brut === null)
    throw new ErreurMetier('RECONSTRUCTION_MANIFEST_MISSING', 404, 'manifeste de sauvegarde absent du dépôt');
  return analyserManifeste(new TextDecoder().decode(brut), sauvegarde);
}

/** Tête scellée du journal d'audit : dernier rang et son empreinte (rang 0 et '' si rien n'est scellé). */
export async function teteScellee(pool: pg.Pool): Promise<{ rang: number; empreinte: string }> {
  const r = await pool.query<{ rang: string; empreinte: Buffer }>(
    'SELECT rang, empreinte FROM journal_audit WHERE rang IS NOT NULL ORDER BY rang DESC LIMIT 1',
  );
  const l = r.rows[0];
  return l === undefined
    ? { rang: 0, empreinte: '' }
    : { rang: Number(l.rang), empreinte: l.empreinte.toString('hex') };
}

/** Sauvegarde du plan de contrôle (sujet plateforme:controle) ET dépôt de son manifeste hors grappe. */
export async function sauvegarderControle(
  m: MoteurSauvegardes,
  auteur: string,
  sauvegarder: Sauvegarder,
): Promise<string> {
  await sceller(m.pool);
  const tete = await teteScellee(m.pool);
  const r = await sauvegarder(m, 'plateforme:controle', { declencheur: 'manuelle', auteur });
  const lignes = await m.pool.query<ElementManifeste>(
    'SELECT nature, nom, cle_depot, sha256_clair, sha256_chiffre FROM elements_sauvegarde WHERE sauvegarde_id = $1 ORDER BY nom',
    [r.id],
  );
  const manifeste: ManifesteControle = {
    version: 1,
    sauvegarde: r.id,
    sujet: 'plateforme:controle',
    genereLe: (m.maintenant?.() ?? new Date()).toISOString(),
    tete,
    elements: lignes.rows,
  };
  await m.depot.deposer(CLE_MANIFESTE(r.id), new TextEncoder().encode(JSON.stringify(manifeste)), 'application/json');
  return r.id;
}
type Sauvegarder = (
  m: MoteurSauvegardes,
  sujet: 'plateforme:controle',
  o: { declencheur: 'manuelle'; auteur: string },
) => Promise<{ id: string }>;

type Lecture = Pick<MoteurSauvegardes, 'depot' | 'chiffreur' | 'identite'>;

/** Empreintes observées sur les objets du dépôt (chiffré et, avec l'identité, clair) comparées au manifeste. */
export async function lireEtControler(
  m: Lecture,
  manifeste: ManifesteControle,
): Promise<{ empreintes: EmpreinteElement[]; clairs: Map<string, Uint8Array> }> {
  const empreintes: EmpreinteElement[] = [];
  const clairs = new Map<string, Uint8Array>();
  const identite = m.identite === undefined ? undefined : await m.identite();
  for (const e of manifeste.elements) {
    const objet = await m.depot.lire(e.cle_depot);
    empreintes.push({
      element: `${e.nom}#chiffre`,
      attendue: e.sha256_chiffre,
      observee: objet === null ? '' : sha256(objet),
    });
    let observeeClair = '';
    if (objet !== null && identite !== undefined) {
      try {
        const clair = await m.chiffreur.dechiffrer(objet, identite);
        observeeClair = sha256(clair);
        clairs.set(e.nom, clair);
      } catch {
        observeeClair = '';
      }
    }
    empreintes.push({ element: `${e.nom}#clair`, attendue: e.sha256_clair, observee: observeeClair });
  }
  return { empreintes, clairs };
}

export interface EtatQuorum {
  readonly etat: EtatReconstruction;
  readonly generation: number;
  readonly verifieRang: number | null;
  readonly verifieLe: Date | null;
}

export async function lireEtatQuorum(pool: pg.Pool): Promise<EtatQuorum> {
  const r = await pool.query<{
    etat: EtatReconstruction;
    generation: string;
    verifie_rang: string | null;
    verifie_le: Date | null;
  }>('SELECT etat, generation, verifie_rang, verifie_le FROM reconstruction_quorum WHERE id = 1');
  const l = r.rows[0];
  if (l === undefined) throw new ErreurMetier('RECONSTRUCTION_STATE_UNAVAILABLE', 503, 'état de reconstruction absent');
  return {
    etat: l.etat,
    generation: Number(l.generation),
    verifieRang: l.verifie_rang === null ? null : Number(l.verifie_rang),
    verifieLe: l.verifie_le,
  };
}

/**
 * Garde HTTP (CLU-22) : une requête qui modifie l'état n'est servie que dans l'état ECRITURE ; une lecture,
 * seulement si l'état la permet. État illisible : refus (échec fermé). À brancher par le serveur avant toute route.
 */
export async function garderRequete(lire: () => Promise<EtatQuorum>, methode: string): Promise<void> {
  let etat: EtatQuorum;
  try {
    etat = await lire();
  } catch {
    throw new ErreurMetier(
      'RECONSTRUCTION_STATE_UNAVAILABLE',
      503,
      'état de reconstruction illisible : requête refusée',
    );
  }
  const lecture = ['GET', 'HEAD', 'OPTIONS'].includes(methode.toUpperCase());
  if (lecture ? lectureAutorisee(etat.etat) : ecritureAutorisee(etat.etat)) return;
  throw new ErreurMetier(
    lecture ? 'RECONSTRUCTION_IN_PROGRESS' : 'RECONSTRUCTION_READ_ONLY',
    503,
    lecture
      ? 'plan de contrôle en reconstruction'
      : 'plan de contrôle en lecture seule : intégrité non vérifiée après reconstruction (CLU-22)',
  );
}

/** Applique un événement : machine côté code, puis côté base (qui la refait), avec l'entrée d'audit `reconstruction.*`. */
export async function transiterQuorum(
  proprietaire: pg.Pool,
  evenement: EvenementReconstruction,
  o: {
    readonly auteur: string;
    readonly verdict?: VerdictIntegrite;
    readonly tete?: { readonly rang: number; readonly empreinte: string };
    readonly detail?: Record<string, unknown>;
  },
): Promise<EtatReconstruction> {
  const avant = await lireEtatQuorum(proprietaire);
  const t = transiterReconstruction(avant.etat, evenement, o.verdict);
  if (!t.ok) throw new ErreurMetier('RECONSTRUCTION_TRANSITION_REFUSED', 409, t.detail);
  return transaction(proprietaire, async (c) => {
    const r = await c.query<{ e: EtatReconstruction }>('SELECT reconstruction_transiter($1, $2, $3) AS e', [
      evenement,
      o.tete?.rang ?? null,
      o.tete === undefined || o.tete.empreinte === '' ? null : Buffer.from(o.tete.empreinte, 'hex'),
    ]);
    const etat = r.rows[0]?.e ?? (t.etat as EtatReconstruction);
    await auditer(c, {
      auteur: o.auteur,
      action: `reconstruction.${evenement}`,
      ressource: 'plan-de-controle/quorum',
      avant: { etat: avant.etat },
      apres: { etat, ...(o.verdict === undefined ? {} : { motifs: o.verdict.motifs }), ...(o.detail ?? {}) },
    });
    return etat;
  });
}

const controle = async (f: () => Promise<{ detail: string } | null>): Promise<ResultatControle | undefined> => {
  try {
    const ecart = await f();
    return ecart === null ? { ok: true } : { ok: false, detail: ecart.detail };
  } catch {
    return undefined; // contrôle impossible : jamais « sain »
  }
};

/** Dernier état confirmé hors grappe : dernière entrée de l'ancre (rang et empreinte). Ancre vide ou illisible : inconnu. */
export async function dernierConfirme(e: EntrepotAncre): Promise<{ rang: number; empreinte: string } | undefined> {
  try {
    const noms = await e.lister();
    const dernier = noms.at(-1);
    if (dernier === undefined) return undefined;
    const lignes = (await e.lire(dernier)).split('\n').filter((l) => l !== '');
    const v = JSON.parse(lignes.at(-1) ?? '') as { rang?: unknown; empreinte?: unknown };
    return typeof v.rang === 'number' && typeof v.empreinte === 'string'
      ? { rang: v.rang, empreinte: v.empreinte }
      : undefined;
  } catch {
    return undefined;
  }
}

export interface OptionsVerification {
  readonly ancre: EntrepotAncre;
  /** Empreintes (catalogue contre objets lus) de la sauvegarde restaurée ; absent ou en panne : non contrôlé. */
  readonly empreintes: () => Promise<readonly EmpreinteElement[]>;
  /** Constat d'etcd après reconstruction ; son absence refuse si `exigerEtcd`. */
  readonly etcd?: () => Promise<ConstatEtcd>;
  readonly exigerEtcd?: boolean;
  /**
   * Tête scellée relevée juste après la restauration, AVANT toute entrée `reconstruction.*` : c'est elle qui est
   * comparée au dernier état confirmé (les entrées de la reconstruction ne doivent jamais masquer un manque).
   */
  readonly teteRestauree?: { readonly rang: number };
  readonly auteur: string;
}

/** Constat COMPLET d'intégrité de la base reconstruite (lecture seule). */
export async function constaterIntegrite(pool: pg.Pool, o: OptionsVerification): Promise<ConstatIntegrite> {
  const chaine = await controle(async () => {
    const a = await verifierChaine(pool);
    return a === null ? null : { detail: `rang ${String(a.rang)} (${a.motif})` };
  });
  const ancre = await controle(async () => {
    const a = await verifierAncre(pool, o.ancre);
    return a === null ? null : { detail: `rang ${String(a.rang)} (${a.motif})` };
  });
  let empreintesSauvegarde: readonly EmpreinteElement[] | undefined;
  try {
    empreintesSauvegarde = await o.empreintes();
  } catch {
    empreintesSauvegarde = undefined;
  }
  const confirme = await dernierConfirme(o.ancre);
  let reconstruit: ConstatIntegrite['reconstruit'];
  try {
    const t = o.teteRestauree ?? (await teteScellee(pool));
    let empreinteAuRang: string | undefined;
    if (confirme !== undefined) {
      const r = await pool.query<{ empreinte: Buffer }>('SELECT empreinte FROM journal_audit WHERE rang = $1', [
        confirme.rang,
      ]);
      empreinteAuRang = r.rows[0]?.empreinte.toString('hex');
    }
    reconstruit = { dernierRang: t.rang, empreinteAuRangConfirme: empreinteAuRang };
  } catch {
    reconstruit = undefined;
  }
  let etcd: ConstatEtcd | undefined;
  if (o.etcd !== undefined) {
    try {
      etcd = await o.etcd();
    } catch {
      etcd = undefined;
    }
  }
  return { chaine, ancre, empreintesSauvegarde, dernierConfirme: confirme, reconstruit, etcd };
}

/**
 * Vérification d'intégrité puis, SEULEMENT si le verdict est positif, reprise de l'écriture. Sinon : INTEGRITE_REFUSEE
 * (lecture seule), avec les motifs. L'état doit être LECTURE_SEULE.
 */
export async function verifierEtReprendre(
  proprietaire: pg.Pool,
  o: OptionsVerification,
): Promise<{ etat: EtatReconstruction; verdict: VerdictIntegrite }> {
  const avant = await lireEtatQuorum(proprietaire);
  if (avant.etat !== 'LECTURE_SEULE')
    throw new ErreurMetier(
      'RECONSTRUCTION_TRANSITION_REFUSED',
      409,
      `vérification d'intégrité impossible depuis l'état ${avant.etat}`,
    );
  await sceller(proprietaire);
  const tete = await teteScellee(proprietaire);
  const constat = await constaterIntegrite(proprietaire, o);
  const verdict = evaluerIntegrite(constat, { exigerEtcd: o.exigerEtcd ?? false });
  if (!verdict.ok) {
    const etat = await transiterQuorum(proprietaire, 'integrite_refusee', { auteur: o.auteur, verdict });
    return { etat, verdict };
  }
  const etat = await transiterQuorum(proprietaire, 'integrite_verifiee', { auteur: o.auteur, verdict, tete });
  return { etat, verdict };
}

export interface OptionsReconstruction extends Omit<OptionsVerification, 'empreintes'> {
  /** Empreintes à contrôler ; par défaut : le manifeste contre les objets du dépôt, relus. */
  readonly empreintes?: OptionsVerification['empreintes'];
  readonly moteur: Lecture;
  readonly source: SourceSujet;
  readonly sauvegardeId: string;
  readonly cible: CibleRestauration;
  /** Pool PROPRIÉTAIRE de la base reconstruite (l'application ne change jamais l'état de reconstruction). */
  readonly ouvrirBase: (c: CibleRestauration) => Promise<pg.Pool>;
}

export interface RapportReconstruction {
  readonly etat: EtatReconstruction;
  readonly verdict: VerdictIntegrite;
  readonly restaures: readonly string[];
  readonly pool: pg.Pool;
}

/**
 * Reconstruction du plan de contrôle depuis la sauvegarde désignée (la dernière du site de sauvegarde) :
 * lecture et contrôle de tout, restauration, passage en lecture seule, vérification d'intégrité, reprise de
 * l'écriture si (et seulement si) le verdict est positif. L'API ne doit pas servir la base avant la fin.
 */
export async function reconstruireControle(o: OptionsReconstruction): Promise<RapportReconstruction> {
  const manifeste = await lireManifeste(o.moteur.depot, o.sauvegardeId);
  if (o.moteur.identite === undefined)
    throw new ErreurMetier(
      'RESTORE_KEY_UNAVAILABLE',
      503,
      'identité de restauration non fournie par le site de sauvegarde',
    );
  // Tout est lu, contrôlé et déchiffré AVANT la première écriture.
  const { empreintes, clairs } = await lireEtControler(o.moteur, manifeste);
  const fautive = empreintes.find((e) => e.attendue === '' || e.attendue !== e.observee);
  if (fautive !== undefined)
    throw new ErreurMetier('BACKUP_CORRUPTED', 422, `empreinte différente ou objet absent : ${fautive.element}`);
  const restaures: string[] = [];
  for (const e of manifeste.elements) {
    const clair = clairs.get(e.nom);
    if (clair === undefined) throw new ErreurMetier('BACKUP_CORRUPTED', 422, `élément illisible : ${e.nom}`);
    const ref: ElementRef = { nature: e.nature, nom: e.nom };
    await o.source.restaurer(ref, clair, o.cible);
    restaures.push(e.nom);
  }
  const pool = await o.ouvrirBase(o.cible);
  await sceller(pool);
  const teteRestauree = await teteScellee(pool);
  // La sauvegarde porte l'état de son époque (ECRITURE) : la base reconstruite repart de la perte, en lecture seule.
  const d = { sauvegarde: o.sauvegardeId, elements: restaures };
  await transiterQuorum(pool, 'perdre_quorum', { auteur: o.auteur, detail: d });
  await transiterQuorum(pool, 'demarrer_reconstruction', { auteur: o.auteur, detail: d });
  await transiterQuorum(pool, 'reconstruction_terminee', { auteur: o.auteur, detail: d });
  const v = await verifierEtReprendre(pool, {
    ...o,
    teteRestauree,
    empreintes: o.empreintes ?? (async () => (await lireEtControler(o.moteur, manifeste)).empreintes),
  });
  return { ...v, restaures, pool };
}
