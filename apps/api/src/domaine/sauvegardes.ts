import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction } from '../donnees/base.js';
import type { PorteDonnees } from './deploiement.js';
import { ErreurMetier } from './erreurs.js';
import type { DepotObjets } from './depot-medias.js';
import { sha256, type Chiffreur } from './sauvegardes-chiffrement.js';
import { executerLocal } from './sauvegardes-sources.js';
import type { EmettreAlerte } from './pki.js';

/**
 * T3-03 — sauvegardes (BAK-01, BAK-02, BAK-04, BAK-07, BAK-08).
 *
 * Le moteur orchestre et catalogue ; la donnée ne sort du site que CHIFFRÉE (BAK-04). Il ne détruit jamais un objet
 * déposé : le dépôt refuse l'écrasement, la fin de vie d'une sauvegarde marque une PURGE demandée au site de
 * sauvegarde (BAK-05, T3-04). Les volumes et objets volumineux passent par restic directement depuis la grappe
 * (E-25 §1) : ce moteur ne les copie pas en mémoire ; ils ne sont pas couverts ici.
 */

export const JOURS_RETENTION = 30;
/** TDR §16.1 : 30 jours, plus 8 sauvegardes hebdomadaires (86 jours, E-25) pour la sauvegarde de référence. */
export const JOURS_RETENTION_REFERENCE = 30 + 8 * 7;
/** BAK-01 : une sauvegarde complète de référence au moins chaque semaine. */
export const JOURS_ENTRE_REFERENCES = 7;
/** BAK-07 : une sauvegarde automatique absente depuis 26 h déclenche l'alerte. */
export const ABSENCE_MAX_MS = 26 * 3_600_000;
/**
 * BAK-07 et E-25 §4 : l'erratum (appliqué par délégation) fixe le RPO des journaux à 5 min avec alerte à 5 min ;
 * le TDR fixait 15 min. Lecture la plus protectrice : alerte à 5 min, niveau « erreur » à 15 min.
 */
export const RETARD_JOURNAUX_ALERTE_MS = 5 * 60_000;
export const RETARD_JOURNAUX_ERREUR_MS = 15 * 60_000;
/** Une vérification d'intégrité par objet et par semaine (BAK-04). */
export const JOURS_ENTRE_VERIFICATIONS = 7;
const EN_COURS_MAX_MS = 2 * 3_600_000;
const ECHECS_PAR_JOUR_MAX = 3;
const JOUR_MS = 86_400_000;

/** États d'une application qui porte des données à protéger (hors brouillon, provisionnement, échec, fin de vie). */
export const ETATS_SAUVEGARDES = [
  'EN_SERVICE',
  'DEGRADEE',
  'ARRETEE',
  'DESACTIVEE',
  'SUSPENDUE',
  'MISE_A_JOUR',
  'RETOUR_ARRIERE',
] as const;

export type Sujet =
  `application:${string}` | 'plateforme:supervision' | 'plateforme:registre-images' | 'plateforme:controle';
export type NatureElement =
  | 'base-logique'
  | 'base-physique'
  | 'archive-dossier'
  // BAK-03 (T3-04), migration 0054 : volumes, objets (restic), secrets, configuration, noms.
  | 'volume'
  | 'objets'
  | 'secrets'
  | 'configuration'
  | 'noms';
export interface ElementRef {
  readonly nature: NatureElement;
  readonly nom: string;
}
export type CibleRestauration = { readonly lieu: 'origine' } | { readonly lieu: 'isole'; readonly espace: string };

export interface SourceSujet {
  lister(): Promise<readonly ElementRef[]>;
  /** Le CLAIR de l'élément, en mémoire seulement. */
  exporter(e: ElementRef): Promise<Uint8Array>;
  restaurer(e: ElementRef, octets: Uint8Array, cible: CibleRestauration): Promise<void>;
}
export interface PorteSources {
  pour(sujet: Sujet): Promise<SourceSujet | undefined>;
}

export interface SegmentEnAttente {
  readonly nom: string;
  readonly produitLe: Date;
}
/** Journaux PostgreSQL (WAL) produits par une grappe et pas encore acquittés : source de l'archivage (BAK-07). */
export interface PorteJournaux {
  enAttente(grappe: string): Promise<readonly SegmentEnAttente[]>;
  lire(grappe: string, segment: string): Promise<Uint8Array>;
  /** La grappe peut recycler le segment : appelé seulement après dépôt chiffré ET inscription au catalogue. */
  acquitter(grappe: string, segment: string): Promise<void>;
}
/** Reconstitue une base à un instant donné, sur un espace ISOLÉ, depuis une copie physique et ses journaux. */
export interface PorteRecuperation {
  recuperer(d: {
    readonly grappe: string;
    readonly base: Uint8Array;
    readonly segments: readonly { readonly nom: string; readonly octets: Uint8Array }[];
    readonly instant: Date;
    readonly baseDeDonnees: string;
  }): Promise<Uint8Array>;
}

export interface MoteurSauvegardes {
  readonly pool: pg.Pool;
  /** Dépôt du site de sauvegarde (clé d'écriture sans suppression, E-25 §3). */
  readonly depot: DepotObjets;
  readonly chiffreur: Chiffreur;
  /** Destinataire age (clé PUBLIQUE) : seule chose que la grappe détient. */
  readonly destinataire: string;
  /** Identité de restauration, fournie par le site de sauvegarde au moment voulu ; absente = restauration refusée. */
  readonly identite?: (() => Promise<string>) | undefined;
  readonly sources: PorteSources;
  readonly journaux?: PorteJournaux | undefined;
  readonly recuperation?: PorteRecuperation | undefined;
  /** Grappes dont les journaux sont archivés et surveillés. */
  readonly grappes?: readonly string[];
  /** BAK-08 : données de la plateforme sauvegardées comme celles des applications. */
  readonly sujetsPlateforme?: readonly ('supervision' | 'registre-images' | 'controle')[];
  /** Taille d'un segment de journal en octets (défaut 16 Mio). */
  readonly tailleSegment?: number;
  readonly alerter?: EmettreAlerte;
  readonly maintenant?: () => Date;
}

const maintenant = (m: MoteurSauvegardes): Date => m.maintenant?.() ?? new Date();
const jourUtc = (d: Date): string => d.toISOString().slice(0, 10);
const cleDe = (sujet: Sujet): string => sujet.replace(':', '/');
const codeDe = (e: unknown): string =>
  e instanceof ErreurMetier
    ? e.code
    : /^[A-Z][A-Z0-9_]{2,60}$/.test((e as Error).name)
      ? (e as Error).name
      : 'BACKUP_ECHEC';

export interface ResultatSauvegarde {
  readonly id: string;
  readonly sujet: Sujet;
  readonly reference: boolean;
  /** Vrai si la sauvegarde automatique du jour existait déjà (rien n'a été refait : INV-07). */
  readonly dejaFaite: boolean;
  readonly elements: readonly string[];
}

/** Segment de journal où démarre une copie physique : « START WAL LOCATION: … (file …) » de backup_label. */
async function segmentDeDepart(copie: Uint8Array): Promise<string> {
  let etiquette = '';
  try {
    etiquette = new TextDecoder().decode(await executerLocal(['tar', '-xOf', '-', './backup_label'], copie));
  } catch {
    /* étiquette absente : refusée ci-dessous */
  }
  const segment = /START WAL LOCATION: \S+ \(file ([0-9A-F]{24})\)/.exec(etiquette)?.[1];
  if (segment === undefined)
    throw new ErreurMetier('BACKUP_COPIE_ILLISIBLE', 422, 'copie physique sans segment de départ (backup_label)');
  return segment;
}

/** Dépose sans jamais écraser : un objet déposé est définitif (BAK-05). */
async function deposerUneFois(m: MoteurSauvegardes, cle: string, octets: Uint8Array): Promise<void> {
  if ((await m.depot.lire(cle)) !== null)
    throw new ErreurMetier('BACKUP_OBJECT_EXISTS', 409, `objet déjà déposé : ${cle}`);
  await m.depot.deposer(cle, octets, 'application/octet-stream');
}

/** Alerte unique par incident (INV-07) : inscrite d'abord, émise seulement si elle est nouvelle. */
async function alerterUneFois(
  m: MoteurSauvegardes,
  cle: string,
  type: 'echec' | 'absente' | 'journaux_en_retard' | 'integrite',
  niveau: 'alerte' | 'erreur',
  message: string,
  champs: Record<string, unknown>,
): Promise<boolean> {
  const r = await m.pool.query(
    'INSERT INTO alertes_sauvegarde (cle, type, niveau, alerte_le) VALUES ($1, $2, $3, $4) ON CONFLICT (cle) DO NOTHING',
    [cle, type, niveau, maintenant(m)],
  );
  if (r.rowCount !== 1) return false;
  m.alerter?.(niveau, message, champs);
  return true;
}

/**
 * BAK-01, BAK-02, BAK-04 : une sauvegarde (automatique, manuelle, avant migration ou finale). Chaque élément est
 * exporté, chiffré (age), sommé (clair et chiffré), puis déposé SANS écrasement ; le catalogue ne le dit réussi
 * qu'à la fin. Toute panne laisse une sauvegarde ECHEC, alertée (BAK-07), jamais une sauvegarde à moitié réussie.
 */
export async function sauvegarder(
  m: MoteurSauvegardes,
  sujet: Sujet,
  o: {
    readonly declencheur: 'automatique' | 'manuelle' | 'pre_migration' | 'finale';
    readonly reference?: boolean;
    readonly auteur: string;
  },
): Promise<ResultatSauvegarde> {
  const debut = maintenant(m);
  const applicationId = sujet.startsWith('application:') ? sujet.slice('application:'.length) : null;
  const jour = o.declencheur === 'automatique' ? jourUtc(debut) : null;
  const reference = o.reference ?? o.declencheur !== 'automatique';
  let id: string;
  try {
    const r = await m.pool.query<{ id: string }>(
      `INSERT INTO sauvegardes (sujet, application_id, declencheur, reference, jour, auteur, debut)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [sujet, applicationId, o.declencheur, reference, jour, o.auteur, debut],
    );
    id = r.rows[0]?.id ?? '';
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      const ex = await m.pool.query<{ id: string; reference: boolean }>(
        "SELECT id, reference FROM sauvegardes WHERE sujet = $1 AND jour = $2 AND declencheur = 'automatique' AND etat <> 'ECHEC'",
        [sujet, jour],
      );
      return {
        id: ex.rows[0]?.id ?? '',
        sujet,
        reference: ex.rows[0]?.reference ?? false,
        dejaFaite: true,
        elements: [],
      };
    }
    throw e;
  }
  const noms: string[] = [];
  try {
    const source = await m.sources.pour(sujet);
    if (source === undefined) throw new ErreurMetier('BACKUP_SOURCE_ABSENTE', 422, `aucune source pour ${sujet}`);
    const elements = await source.lister();
    if (elements.length === 0) throw new ErreurMetier('BACKUP_SANS_ELEMENT', 422, `${sujet} : rien à sauvegarder`);
    for (const e of elements) {
      const clair = await source.exporter(e);
      const chiffre = await m.chiffreur.chiffrer(clair, m.destinataire);
      const cle = `sauvegardes/${cleDe(sujet)}/${id}/${e.nom}.age`;
      await deposerUneFois(m, cle, chiffre);
      // Copie physique : le segment de journal de départ (backup_label) borne la chaîne de journaux de la restauration.
      const debutJournal = e.nature === 'base-physique' ? await segmentDeDepart(clair) : null;
      await m.pool.query(
        `INSERT INTO elements_sauvegarde (sauvegarde_id, nature, nom, cle_depot, taille_claire, taille_chiffree, sha256_clair, sha256_chiffre, journal_debut)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, e.nature, e.nom, cle, clair.length, chiffre.length, sha256(clair), sha256(chiffre), debutJournal],
      );
      noms.push(e.nom);
    }
    const fin = maintenant(m);
    const retention = new Date(fin.getTime() + (reference ? JOURS_RETENTION_REFERENCE : JOURS_RETENTION) * JOUR_MS);
    await m.pool.query(
      "UPDATE sauvegardes SET etat = 'REUSSIE', fin = $2, retention_jusqu_a = $3 WHERE id = $1 AND etat = 'EN_COURS'",
      [id, fin, retention],
    );
    return { id, sujet, reference, dejaFaite: false, elements: noms };
  } catch (e) {
    const code = codeDe(e);
    await m.pool.query(
      "UPDATE sauvegardes SET etat = 'ECHEC', erreur_code = $2, fin = $3 WHERE id = $1 AND etat = 'EN_COURS'",
      [id, code, maintenant(m)],
    );
    await alerterUneFois(m, `echec:${id}`, 'echec', 'erreur', `sauvegarde échouée : ${sujet} (BAK-07)`, {
      sauvegarde: id,
      sujet,
      code,
    });
    throw new ErreurMetier('BACKUP_FAILED', 502, `sauvegarde de ${sujet} échouée (${code})`);
  }
}

/** Sujets à sauvegarder chaque jour : applications actives et données de la plateforme (BAK-08). */
export async function sujetsActifs(m: MoteurSauvegardes): Promise<{ sujet: Sujet; depuis: Date }[]> {
  const r = await m.pool.query<{ id: string; cree_le: Date }>(
    'SELECT id, cree_le FROM applications WHERE etat = ANY($1) ORDER BY cree_le, id',
    [ETATS_SAUVEGARDES],
  );
  return [
    ...r.rows.map((l) => ({ sujet: `application:${l.id}` as Sujet, depuis: l.cree_le })),
    ...(m.sujetsPlateforme ?? []).map((p) => ({ sujet: `plateforme:${p}` as Sujet, depuis: new Date(0) })),
  ];
}

export interface BilanPlanification {
  readonly produites: readonly ResultatSauvegarde[];
  readonly dejaFaites: readonly Sujet[];
  readonly echecs: readonly { sujet: Sujet; code: string }[];
}

/**
 * BAK-01 : une sauvegarde automatique par jour (UTC) et par sujet actif ; la première de chaque semaine (ou la
 * première tout court) est la sauvegarde COMPLÈTE de référence. Le jour déjà sauvegardé n'est pas refait ; une
 * panne d'un sujet n'empêche pas les autres, et une tentative échouée est reprise (trois par jour au plus).
 */
export async function planifierQuotidiennes(m: MoteurSauvegardes): Promise<BilanPlanification> {
  const t = maintenant(m);
  // Une sauvegarde « en cours » depuis trop longtemps est un processus mort : elle devient un échec alerté.
  const perimees = await m.pool.query<{ id: string; sujet: string }>(
    "SELECT id, sujet FROM sauvegardes WHERE etat = 'EN_COURS' AND debut < $1",
    [new Date(t.getTime() - EN_COURS_MAX_MS)],
  );
  for (const p of perimees.rows) {
    await m.pool.query(
      "UPDATE sauvegardes SET etat = 'ECHEC', erreur_code = 'BACKUP_INTERROMPUE', fin = $2 WHERE id = $1 AND etat = 'EN_COURS'",
      [p.id, t],
    );
    await alerterUneFois(m, `echec:${p.id}`, 'echec', 'erreur', `sauvegarde interrompue : ${p.sujet} (BAK-07)`, {
      sauvegarde: p.id,
      sujet: p.sujet,
    });
  }
  const produites: ResultatSauvegarde[] = [];
  const dejaFaites: Sujet[] = [];
  const echecs: { sujet: Sujet; code: string }[] = [];
  for (const { sujet } of await sujetsActifs(m)) {
    const jour = jourUtc(t);
    const etat = await m.pool.query<{ fait: boolean; echecs: string }>(
      `SELECT bool_or(etat <> 'ECHEC') AS fait, count(*) FILTER (WHERE etat = 'ECHEC') AS echecs
         FROM sauvegardes WHERE sujet = $1 AND jour = $2 AND declencheur = 'automatique'`,
      [sujet, jour],
    );
    if (etat.rows[0]?.fait === true) {
      dejaFaites.push(sujet);
      continue;
    }
    if (Number(etat.rows[0]?.echecs ?? 0) >= ECHECS_PAR_JOUR_MAX) continue;
    const ref = await m.pool.query(
      "SELECT 1 FROM sauvegardes WHERE sujet = $1 AND reference AND etat IN ('REUSSIE', 'EXPIREE') AND debut > $2 LIMIT 1",
      [sujet, new Date(t.getTime() - JOURS_ENTRE_REFERENCES * JOUR_MS)],
    );
    try {
      produites.push(
        await sauvegarder(m, sujet, {
          declencheur: 'automatique',
          reference: ref.rowCount === 0,
          auteur: 'systeme:sauvegardes',
        }),
      );
    } catch (e) {
      echecs.push({ sujet, code: e instanceof ErreurMetier ? e.code : 'BACKUP_ECHEC' });
    }
  }
  return { produites, dejaFaites, echecs };
}

/** APP-02, APP-06 : la porte de sauvegarde que consomme le moteur de déploiement (`migrer` reste à l'appelant). */
export function porteSauvegardes(m: MoteurSauvegardes, migrer: PorteDonnees['migrer']): PorteDonnees {
  const pour = async (technique: string, declencheur: 'pre_migration' | 'finale'): Promise<{ id: string }> => {
    const a = await m.pool.query<{ id: string }>('SELECT id FROM applications WHERE identifiant_technique = $1', [
      technique,
    ]);
    const id = a.rows[0]?.id;
    if (id === undefined) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
    const r = await sauvegarder(m, `application:${id}`, { declencheur, auteur: 'systeme:deploiement' });
    return { id: r.id };
  };
  return {
    sauvegarder: (technique) => pour(technique, 'pre_migration'),
    sauvegardeFinale: (technique) => pour(technique, 'finale'),
    migrer,
    restaurer: async (_technique, sauvegardeId) => {
      await restaurer(m, { sauvegardeId, cible: { lieu: 'origine' }, auteur: 'systeme:retour-arriere' });
    },
  };
}

interface LigneSauvegarde {
  id: string;
  sujet: Sujet;
  etat: string;
  retention_jusqu_a: Date | null;
  fin: Date | null;
}
interface LigneElement {
  id: string;
  nature: NatureElement;
  nom: string;
  cle_depot: string;
  sha256_clair: string;
  sha256_chiffre: string;
}

async function lireSauvegarde(m: MoteurSauvegardes, id: string): Promise<LigneSauvegarde> {
  const r = await m.pool.query<LigneSauvegarde>(
    'SELECT id, sujet, etat, retention_jusqu_a, fin FROM sauvegardes WHERE id = $1',
    [id],
  );
  const l = r.rows[0];
  if (l === undefined) throw new ErreurMetier('BACKUP_NOT_FOUND', 404, 'sauvegarde introuvable');
  return l;
}
const elementsDe = async (m: MoteurSauvegardes, id: string): Promise<LigneElement[]> =>
  (
    await m.pool.query<LigneElement>(
      'SELECT id, nature, nom, cle_depot, sha256_clair, sha256_chiffre FROM elements_sauvegarde WHERE sauvegarde_id = $1 ORDER BY nom',
      [id],
    )
  ).rows;

/** Lit un objet du dépôt et en contrôle la somme AVANT toute utilisation (clair ou chiffré). */
async function lireControle(
  m: MoteurSauvegardes,
  e: { cle_depot: string; sha256_chiffre: string },
): Promise<Uint8Array> {
  const o = await m.depot.lire(e.cle_depot);
  if (o === null) throw new ErreurMetier('BACKUP_OBJECT_MISSING', 410, `objet absent du dépôt : ${e.cle_depot}`);
  if (sha256(o) !== e.sha256_chiffre)
    throw new ErreurMetier('BACKUP_CORRUPTED', 422, `somme de contrôle différente : ${e.cle_depot}`);
  return o;
}

async function dechiffrerControle(
  m: MoteurSauvegardes,
  e: { cle_depot: string; sha256_chiffre: string; sha256_clair: string },
  identite: string,
): Promise<Uint8Array> {
  const clair = await m.chiffreur.dechiffrer(await lireControle(m, e), identite);
  if (sha256(clair) !== e.sha256_clair)
    throw new ErreurMetier('BACKUP_CORRUPTED', 422, `somme du clair différente : ${e.cle_depot}`);
  return clair;
}

/**
 * BAK-02 : restauration complète (tous les éléments) ou d'UN élément (une seule base), vers l'origine ou un
 * espace isolé. Tous les éléments sont lus, contrôlés et déchiffrés AVANT la première écriture : une sauvegarde
 * corrompue ne laisse jamais une restauration à moitié faite.
 */
export async function restaurer(
  m: MoteurSauvegardes,
  o: { sauvegardeId: string; elements?: readonly string[]; cible: CibleRestauration; auteur: string },
): Promise<{ restaures: readonly string[] }> {
  const s = await lireSauvegarde(m, o.sauvegardeId);
  if (s.etat !== 'REUSSIE') throw new ErreurMetier('BACKUP_NOT_RESTORABLE', 409, `sauvegarde à l'état ${s.etat}`);
  if (m.identite === undefined)
    throw new ErreurMetier(
      'RESTORE_KEY_UNAVAILABLE',
      503,
      'identité de restauration non fournie par le site de sauvegarde',
    );
  const tous = await elementsDe(m, s.id);
  const choisis = o.elements === undefined ? tous : tous.filter((e) => o.elements?.includes(e.nom));
  if (choisis.length === 0 || (o.elements !== undefined && choisis.length !== new Set(o.elements).size))
    throw new ErreurMetier('BACKUP_ELEMENT_NOT_FOUND', 404, 'élément introuvable dans cette sauvegarde');
  const source = await m.sources.pour(s.sujet);
  if (source === undefined) throw new ErreurMetier('BACKUP_SOURCE_ABSENTE', 422, `aucune source pour ${s.sujet}`);
  const identite = await m.identite();
  const prets: { e: LigneElement; clair: Uint8Array }[] = [];
  for (const e of choisis) prets.push({ e, clair: await dechiffrerControle(m, e, identite) });
  for (const { e, clair } of prets) await source.restaurer({ nature: e.nature, nom: e.nom }, clair, o.cible);
  await transaction(m.pool, (c) =>
    auditer(c, {
      auteur: o.auteur,
      action: 'sauvegarde.restaurer',
      ressource: `sauvegarde/${s.id}`,
      apres: { elements: choisis.map((e) => e.nom), cible: o.cible.lieu },
    }),
  );
  return { restaures: choisis.map((e) => e.nom) };
}

/** BAK-02 : téléchargement CHIFFRÉ d'un élément — jamais le clair ; la somme est contrôlée avant remise. */
export async function telecharger(
  m: MoteurSauvegardes,
  o: { sauvegardeId: string; element: string; auteur: string },
): Promise<{ octets: Uint8Array; sha256: string }> {
  const s = await lireSauvegarde(m, o.sauvegardeId);
  if (s.etat !== 'REUSSIE') throw new ErreurMetier('BACKUP_NOT_RESTORABLE', 409, `sauvegarde à l'état ${s.etat}`);
  const e = (await elementsDe(m, s.id)).find((x) => x.nom === o.element);
  if (e === undefined) throw new ErreurMetier('BACKUP_ELEMENT_NOT_FOUND', 404, 'élément introuvable');
  const octets = await lireControle(m, e);
  await transaction(m.pool, (c) =>
    auditer(c, {
      auteur: o.auteur,
      action: 'sauvegarde.telecharger',
      ressource: `sauvegarde/${s.id}`,
      apres: { element: e.nom },
    }),
  );
  return { octets, sha256: e.sha256_chiffre };
}

/**
 * BAK-02 : suppression d'une ancienne sauvegarde SELON LA RÉTENTION. Refusée avant l'échéance, et refusée pour la
 * dernière sauvegarde réussie d'un sujet. Elle ne détruit rien : la purge est demandée au site de sauvegarde.
 */
export async function supprimerSelonRetention(m: MoteurSauvegardes, id: string): Promise<void> {
  const s = await lireSauvegarde(m, id);
  if (s.etat !== 'REUSSIE') throw new ErreurMetier('BACKUP_NOT_RESTORABLE', 409, `sauvegarde à l'état ${s.etat}`);
  const t = maintenant(m);
  if (s.retention_jusqu_a === null || t < s.retention_jusqu_a)
    throw new ErreurMetier('RETENTION_ACTIVE', 409, 'rétention non échue');
  const autre = await m.pool.query(
    "SELECT 1 FROM sauvegardes WHERE sujet = $1 AND etat = 'REUSSIE' AND id <> $2 AND fin >= $3 LIMIT 1",
    [s.sujet, s.id, s.fin],
  );
  if (autre.rowCount === 0) throw new ErreurMetier('LAST_BACKUP', 409, 'dernière sauvegarde réussie du sujet');
  await m.pool.query("UPDATE sauvegardes SET etat = 'EXPIREE', expiree_le = $2 WHERE id = $1 AND etat = 'REUSSIE'", [
    s.id,
    t,
  ]);
}

/** Applique la rétention à toutes les sauvegardes échues ; rend le nombre de purges demandées. */
export async function expirerEchues(m: MoteurSauvegardes): Promise<number> {
  const r = await m.pool.query<{ id: string }>(
    "SELECT id FROM sauvegardes WHERE etat = 'REUSSIE' AND retention_jusqu_a <= $1 ORDER BY fin",
    [maintenant(m)],
  );
  let n = 0;
  for (const l of r.rows) {
    try {
      await supprimerSelonRetention(m, l.id);
      n++;
    } catch (e) {
      if (!(e instanceof ErreurMetier && e.code === 'LAST_BACKUP')) throw e;
    }
  }
  return n;
}

/**
 * BAK-04 : vérification d'intégrité hebdomadaire. Chaque élément et chaque journal archivé non expiré qui n'a pas été
 * vérifié depuis 7 jours est relu dans le dépôt : somme du chiffré (sans la clé) et, si l'identité de restauration
 * est disponible, déchiffrement et somme du clair. Tout écart est enregistré et alerté.
 */
export async function verifierIntegrite(
  m: MoteurSauvegardes,
): Promise<{ verifies: number; conformes: number; anomalies: readonly { objet: string; resultat: string }[] }> {
  const t = maintenant(m);
  const limite = new Date(t.getTime() - JOURS_ENTRE_VERIFICATIONS * JOUR_MS);
  const elements = await m.pool.query<LigneElement & { sujet: string }>(
    `SELECT e.id, e.nature, e.nom, e.cle_depot, e.sha256_clair, e.sha256_chiffre, s.sujet
       FROM elements_sauvegarde e JOIN sauvegardes s ON s.id = e.sauvegarde_id
      WHERE s.etat = 'REUSSIE'
        AND NOT EXISTS (SELECT 1 FROM verifications_sauvegarde v WHERE v.objet_type = 'element' AND v.objet_ref = e.id::text AND v.verifie_le > $1)
      ORDER BY e.id`,
    [limite],
  );
  const journaux = await m.pool.query<{
    grappe: string;
    segment: string;
    cle_depot: string;
    sha256_clair: string;
    sha256_chiffre: string;
  }>(
    `SELECT j.grappe, j.segment, j.cle_depot, j.sha256_clair, j.sha256_chiffre FROM journaux_archives j
      WHERE NOT EXISTS (SELECT 1 FROM verifications_sauvegarde v WHERE v.objet_type = 'journal' AND v.objet_ref = j.grappe || '/' || j.segment AND v.verifie_le > $1)
      ORDER BY j.grappe, j.segment`,
    [limite],
  );
  const identite = m.identite === undefined ? undefined : await m.identite();
  const objets = [
    ...elements.rows.map((e) => ({ type: 'element' as const, ref: e.id, lib: `${e.sujet}/${e.nom}`, o: e })),
    ...journaux.rows.map((j) => ({
      type: 'journal' as const,
      ref: `${j.grappe}/${j.segment}`,
      lib: `journal ${j.grappe}/${j.segment}`,
      o: j,
    })),
  ];
  const anomalies: { objet: string; resultat: string }[] = [];
  let conformes = 0;
  for (const x of objets) {
    let resultat: 'conforme' | 'corrompu' | 'absent' = 'conforme';
    try {
      if (identite === undefined) await lireControle(m, x.o);
      else await dechiffrerControle(m, x.o, identite);
    } catch (e) {
      resultat = e instanceof ErreurMetier && e.code === 'BACKUP_OBJECT_MISSING' ? 'absent' : 'corrompu';
    }
    await m.pool.query(
      'INSERT INTO verifications_sauvegarde (objet_type, objet_ref, resultat, profondeur, verifie_le) VALUES ($1, $2, $3, $4, $5)',
      [x.type, x.ref, resultat, identite === undefined ? 'somme' : 'dechiffrement', t],
    );
    if (resultat === 'conforme') conformes++;
    else {
      anomalies.push({ objet: x.lib, resultat });
      await alerterUneFois(
        m,
        `integrite:${x.type}:${x.ref}:${resultat}`,
        'integrite',
        'erreur',
        `intégrité d'une sauvegarde : ${resultat} (BAK-04)`,
        {
          objet: x.lib,
          resultat,
        },
      );
    }
  }
  return { verifies: objets.length, conformes, anomalies };
}

/** Journaux (WAL) : nom du segment suivant, pour détecter un trou (24 hex : chronologie, journal, segment). */
export function segmentSuivant(nom: string, tailleSegment = 16 * 1024 * 1024): string {
  const tli = nom.slice(0, 8);
  const log = parseInt(nom.slice(8, 16), 16);
  const seg = parseInt(nom.slice(16, 24), 16);
  const parLog = Math.floor(0x1_0000_0000 / tailleSegment);
  const [l, s] = seg + 1 >= parLog ? [log + 1, 0] : [log, seg + 1];
  return `${tli}${l.toString(16).toUpperCase().padStart(8, '0')}${s.toString(16).toUpperCase().padStart(8, '0')}`;
}

/**
 * BAK-01, BAK-07 : archive les journaux en attente d'une grappe (chiffrés avant dépôt) puis les acquitte. Un segment
 * n'est acquitté qu'après dépôt ET inscription au catalogue : une panne du dépôt le laisse en attente, et le retard
 * qui grandit déclenche l'alerte (evaluerAlertes).
 */
export async function archiverJournaux(m: MoteurSauvegardes, grappe: string): Promise<{ archives: number }> {
  if (m.journaux === undefined) throw new ErreurMetier('LOG_SOURCE_ABSENTE', 422, 'aucune source de journaux');
  const attente = [...(await m.journaux.enAttente(grappe))].sort((a, b) => a.nom.localeCompare(b.nom));
  let archives = 0;
  for (const s of attente) {
    const clair = await m.journaux.lire(grappe, s.nom);
    const chiffre = await m.chiffreur.chiffrer(clair, m.destinataire);
    const cle = `journaux/${grappe}/${s.nom}.age`;
    const deja = await m.pool.query('SELECT 1 FROM journaux_archives WHERE grappe = $1 AND segment = $2', [
      grappe,
      s.nom,
    ]);
    if (deja.rowCount === 0) {
      // Reprise après panne entre le dépôt et l'inscription : l'objet déjà déposé est repris tel quel (jamais écrasé) ;
      // sa conformité au clair est contrôlée par la vérification hebdomadaire (déchiffrement).
      const existant = await m.depot.lire(cle);
      if (existant === null) await m.depot.deposer(cle, chiffre, 'application/octet-stream');
      const effectif = existant ?? chiffre;
      await m.pool.query(
        `INSERT INTO journaux_archives (grappe, segment, produit_le, archive_le, cle_depot, taille_chiffree, sha256_clair, sha256_chiffre)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (grappe, segment) DO NOTHING`,
        [grappe, s.nom, s.produitLe, maintenant(m), cle, effectif.length, sha256(clair), sha256(effectif)],
      );
    }
    await m.journaux.acquitter(grappe, s.nom);
    archives++;
  }
  return { archives };
}

/**
 * BAK-02 : restauration d'UNE base à un instant donné (PostgreSQL), sur un espace isolé puis dans la cible.
 * Choisit la dernière copie physique terminée avant l'instant, vérifie que les journaux sont CONTINUS depuis cette
 * copie jusqu'à un segment produit à ou après l'instant ; sinon refuse (jamais une restauration approximative).
 */
export async function restaurerAInstant(
  m: MoteurSauvegardes,
  o: {
    applicationId: string;
    grappe: string;
    baseDeDonnees: string;
    instant: Date;
    cible: CibleRestauration;
    auteur: string;
  },
): Promise<{ sauvegarde: string; segments: number }> {
  if (m.recuperation === undefined || m.identite === undefined)
    throw new ErreurMetier('PITR_UNAVAILABLE', 503, 'restauration à un instant donné non disponible');
  const sujet: Sujet = `application:${o.applicationId}`;
  const b = await m.pool.query<{
    id: string;
    debut: Date;
    journal_debut: string | null;
    element: string;
    cle_depot: string;
    sha256_chiffre: string;
    sha256_clair: string;
  }>(
    `SELECT s.id, s.debut, e.journal_debut, e.id AS element, e.cle_depot, e.sha256_chiffre, e.sha256_clair
       FROM sauvegardes s JOIN elements_sauvegarde e ON e.sauvegarde_id = s.id
      WHERE s.sujet = $1 AND s.etat = 'REUSSIE' AND s.fin <= $2 AND e.nature = 'base-physique' AND e.nom = $3
      ORDER BY s.fin DESC LIMIT 1`,
    [sujet, o.instant, o.grappe],
  );
  const base = b.rows[0];
  if (base === undefined)
    throw new ErreurMetier('RESTORE_POINT_UNAVAILABLE', 422, 'aucune copie de base antérieure à cet instant');
  const j = await m.pool.query<{
    segment: string;
    produit_le: Date;
    cle_depot: string;
    sha256_chiffre: string;
    sha256_clair: string;
  }>(
    'SELECT segment, produit_le, cle_depot, sha256_chiffre, sha256_clair FROM journaux_archives WHERE grappe = $1 AND segment >= $2 ORDER BY segment',
    [o.grappe, base.journal_debut ?? '0'],
  );
  if (base.journal_debut === null)
    throw new ErreurMetier(
      'RESTORE_POINT_UNAVAILABLE',
      422,
      'copie sans segment de départ inscrit : chaîne invérifiable',
    );
  // La chaîne COMMENCE au segment de la copie : un premier segment manquant laisserait un trou avant la reprise.
  if (j.rows[0]?.segment !== base.journal_debut)
    throw new ErreurMetier(
      'RESTORE_POINT_UNAVAILABLE',
      422,
      `journaux manquants au début de la chaîne (segment ${base.journal_debut} attendu)`,
    );
  const requis: typeof j.rows = [];
  for (const l of j.rows) {
    requis.push(l);
    if (l.produit_le >= o.instant) break;
  }
  const dernier = requis[requis.length - 1];
  if (dernier === undefined || dernier.produit_le < o.instant)
    throw new ErreurMetier('RESTORE_POINT_UNAVAILABLE', 422, "journaux archivés insuffisants jusqu'à cet instant");
  for (let i = 1; i < requis.length; i++)
    if (requis[i]?.segment !== segmentSuivant(requis[i - 1]?.segment ?? '', m.tailleSegment))
      throw new ErreurMetier(
        'RESTORE_POINT_UNAVAILABLE',
        422,
        `journaux discontinus avant ${requis[i]?.segment ?? ''}`,
      );
  const identite = await m.identite();
  const copie = await dechiffrerControle(m, base, identite);
  const segments: { nom: string; octets: Uint8Array }[] = [];
  for (const l of requis) segments.push({ nom: l.segment, octets: await dechiffrerControle(m, l, identite) });
  const dump = await m.recuperation.recuperer({
    grappe: o.grappe,
    base: copie,
    segments,
    instant: o.instant,
    baseDeDonnees: o.baseDeDonnees,
  });
  const source = await m.sources.pour(sujet);
  if (source === undefined) throw new ErreurMetier('BACKUP_SOURCE_ABSENTE', 422, `aucune source pour ${sujet}`);
  await source.restaurer({ nature: 'base-logique', nom: o.baseDeDonnees }, dump, o.cible);
  await transaction(m.pool, (c) =>
    auditer(c, {
      auteur: o.auteur,
      action: 'sauvegarde.restaurer_instant',
      ressource: `application/${o.applicationId}`,
      apres: { base: o.baseDeDonnees, instant: o.instant.toISOString(), sauvegarde: base.id, cible: o.cible.lieu },
    }),
  );
  return { sauvegarde: base.id, segments: segments.length };
}

export interface AlerteEmise {
  readonly cle: string;
  readonly niveau: 'alerte' | 'erreur';
  readonly message: string;
}

/**
 * BAK-07 : alertes de sauvegarde. (1) toute sauvegarde échouée ; (2) toute application active (et toute donnée de
 * plateforme) sans sauvegarde réussie depuis 26 h ; (3) archivage des journaux en retard (alerte à 5 min, E-25 ;
 * niveau erreur à 15 min, TDR). Une alerte par incident (INV-07) ; l'incident suivant en produit une nouvelle.
 */
export async function evaluerAlertes(m: MoteurSauvegardes): Promise<AlerteEmise[]> {
  const t = maintenant(m);
  const emises: AlerteEmise[] = [];
  const emettre = async (
    cle: string,
    type: 'echec' | 'absente' | 'journaux_en_retard' | 'integrite',
    niveau: 'alerte' | 'erreur',
    message: string,
    champs: Record<string, unknown>,
  ): Promise<void> => {
    if (await alerterUneFois(m, cle, type, niveau, message, champs)) emises.push({ cle, niveau, message });
  };
  const echecs = await m.pool.query<{ id: string; sujet: string; erreur_code: string }>(
    "SELECT id, sujet, erreur_code FROM sauvegardes WHERE etat = 'ECHEC' ORDER BY debut",
  );
  for (const e of echecs.rows)
    await emettre(`echec:${e.id}`, 'echec', 'erreur', `sauvegarde échouée : ${e.sujet} (BAK-07)`, {
      sauvegarde: e.id,
      sujet: e.sujet,
      code: e.erreur_code,
    });
  for (const { sujet, depuis } of await sujetsActifs(m)) {
    const r = await m.pool.query<{ fin: Date | null }>(
      "SELECT max(fin) AS fin FROM sauvegardes WHERE sujet = $1 AND etat IN ('REUSSIE', 'EXPIREE')",
      [sujet],
    );
    const dernier = r.rows[0]?.fin ?? null;
    const reference = dernier !== null && dernier > depuis ? dernier : depuis;
    if (t.getTime() - reference.getTime() >= ABSENCE_MAX_MS)
      await emettre(
        `absente:${sujet}:${reference.toISOString()}`,
        'absente',
        'erreur',
        `aucune sauvegarde depuis 26 h : ${sujet} (BAK-07)`,
        {
          sujet,
          dernierSucces: dernier === null ? null : dernier.toISOString(),
        },
      );
  }
  if (m.journaux !== undefined)
    for (const grappe of m.grappes ?? []) {
      const attente = [...(await m.journaux.enAttente(grappe))].sort(
        (a, b) => a.produitLe.getTime() - b.produitLe.getTime(),
      );
      const plus = attente[0];
      if (plus === undefined) continue;
      const retard = t.getTime() - plus.produitLe.getTime();
      const champs = {
        grappe,
        segment: plus.nom,
        retardSecondes: Math.round(retard / 1000),
        enAttente: attente.length,
      };
      if (retard > RETARD_JOURNAUX_ALERTE_MS)
        await emettre(
          `journaux:${grappe}:alerte:${plus.nom}`,
          'journaux_en_retard',
          'alerte',
          `archivage des journaux en retard : ${grappe} (BAK-07)`,
          champs,
        );
      if (retard > RETARD_JOURNAUX_ERREUR_MS)
        await emettre(
          `journaux:${grappe}:erreur:${plus.nom}`,
          'journaux_en_retard',
          'erreur',
          `archivage des journaux en retard de plus de 15 min : ${grappe} (BAK-07)`,
          champs,
        );
    }
  return emises;
}
