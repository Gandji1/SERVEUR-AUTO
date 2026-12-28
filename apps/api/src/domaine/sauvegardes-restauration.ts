import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import type {
  CibleRestauration,
  ElementRef,
  MoteurSauvegardes,
  NatureElement,
  SourceSujet,
  Sujet,
} from './sauvegardes.js';
import { sha256 } from './sauvegardes-chiffrement.js';
import { SourcePostgresql, type Executeur } from './sauvegardes-sources.js';

/**
 * BAK-03 (T3-04) — restauration D'APPLICATION : base, objets, volumes, secrets, configuration et noms recréés de
 * manière cohérente, à l'emplacement d'origine ou dans un espace isolé.
 *
 * Cohérence :
 *  1. une sauvegarde porte tous les éléments d'un même instant logique ; la restauration les prend TOUS (hors copie
 *     physique, réservée à la restauration à un instant donné) ;
 *  2. tout est lu, contrôlé (sommes) et déchiffré AVANT la première écriture : une sauvegarde altérée ne laisse
 *     jamais une application à moitié restaurée ;
 *  3. ordre de recréation : noms, secrets, configuration, bases, volumes, objets, dossiers (ce dont dépend une
 *     donnée existe avant elle) ;
 *  4. dans un espace isolé, RIEN n'est écrit à l'origine (ni base, ni volume, ni secret, ni nom) ;
 *  5. chaque élément restauré est CONTRÔLÉ après coup (relecture comparée à la sauvegarde) ; un élément non conforme
 *     rend la restauration non conforme (rapport), jamais un succès affirmé sans contrôle.
 */

export interface VerificationElement {
  readonly element: string;
  readonly conforme: boolean;
  readonly detail: string;
}

/** Une source qui sait contrôler une restauration (lecture seule) et retirer un espace isolé. */
export interface SourceVerifiable extends SourceSujet {
  verifier(e: ElementRef, clair: Uint8Array, cible: CibleRestauration): Promise<VerificationElement>;
  /** Contrôle AVANT toute écriture que la restauration de cet élément est possible (échec : rien n'est écrit). */
  controler?(e: ElementRef, clair: Uint8Array, cible: CibleRestauration): Promise<void>;
  nettoyer?(e: ElementRef, cible: CibleRestauration): Promise<void>;
}

export const ORDRE_NATURES: readonly NatureElement[] = [
  'noms',
  'secrets',
  'configuration',
  'base-logique',
  'volume',
  'objets',
  'archive-dossier',
];

/** Plusieurs sources vérifiables d'un même sujet. */
export function combinerVerifiables(...sources: readonly SourceVerifiable[]): SourceVerifiable {
  const choisir = async (e: ElementRef): Promise<SourceVerifiable> => {
    for (const s of sources) if ((await s.lister()).some((x) => x.nature === e.nature && x.nom === e.nom)) return s;
    throw new Error(`élément inconnu : ${e.nature}/${e.nom}`);
  };
  return {
    lister: async () => (await Promise.all(sources.map((s) => s.lister()))).flat(),
    exporter: async (e) => (await choisir(e)).exporter(e),
    restaurer: async (e, o, c) => (await choisir(e)).restaurer(e, o, c),
    verifier: async (e, o, c) => (await choisir(e)).verifier(e, o, c),
    controler: async (e, o, c) => (await choisir(e)).controler?.(e, o, c),
    nettoyer: async (e, c) => (await choisir(e)).nettoyer?.(e, c),
  };
}

const sansEnTetes = (t: string): string =>
  t
    .split('\n')
    .filter((l) => l.trim() !== '' && !l.startsWith('--') && !/^\\(un)?restrict /.test(l))
    .join('\n');

/**
 * Bases PostgreSQL vérifiables : après restauration, les DONNÉES de la base restaurée (pg_dump --data-only) sont
 * comparées aux données que contient la sauvegarde déchiffrée (pg_restore --data-only) : même contenu, ligne à ligne.
 */
export function sourcePostgresqlVerifiable(
  ex: Executeur,
  bases: readonly string[],
  grappePhysique?: string,
): SourceVerifiable {
  const s = new SourcePostgresql(ex, bases, grappePhysique);
  const nomBase = (e: ElementRef, cible: CibleRestauration): string =>
    cible.lieu === 'isole' ? `iso_${cible.espace}_${e.nom}`.slice(0, 63) : e.nom;
  return {
    lister: () => Promise.resolve(s.lister()),
    exporter: (e) => s.exporter(e),
    restaurer: (e, o, c) => s.restaurer(e, o, c),
    verifier: async (e, clair, cible) => {
      if (e.nature !== 'base-logique') return { element: e.nom, conforme: true, detail: 'sans objet' };
      const attendu = sansEnTetes(
        new TextDecoder().decode(await ex.executer(['pg_restore', '--data-only', '--no-owner', '-f', '-'], clair)),
      );
      const obtenu = sansEnTetes(
        new TextDecoder().decode(await ex.executer(['pg_dump', '--data-only', '--no-owner', '-d', nomBase(e, cible)])),
      );
      const conforme = attendu === obtenu;
      return {
        element: e.nom,
        conforme,
        detail: conforme
          ? `données identiques à la sauvegarde (${String(attendu.split('\n').length)} lignes comparées)`
          : 'données différentes de la sauvegarde',
      };
    },
    nettoyer: async (e, cible) => {
      if (cible.lieu !== 'isole' || e.nature !== 'base-logique') return;
      await ex.executer(['dropdb', '--if-exists', nomBase(e, cible)]);
    },
  };
}

/** Document d'application (secrets, configuration, noms) : exporté en JSON déterministe, recréé et contrôlé. */
export interface PorteDocument {
  exporter(): Promise<Uint8Array>;
  restaurer(octets: Uint8Array, cible: CibleRestauration): Promise<void>;
  /** Relit la cible et la compare au document de la sauvegarde. */
  verifier(octets: Uint8Array, cible: CibleRestauration): Promise<{ conforme: boolean; detail: string }>;
  nettoyer?(cible: CibleRestauration): Promise<void>;
}

type NatureDocument = 'secrets' | 'configuration' | 'noms';

export class SourceDocuments implements SourceVerifiable {
  constructor(private readonly documents: Readonly<Partial<Record<NatureDocument, PorteDocument>>>) {}

  private porte(e: ElementRef): PorteDocument {
    const p = (this.documents as Readonly<Record<string, PorteDocument | undefined>>)[e.nature];
    if (p === undefined || e.nom !== e.nature) throw new Error(`élément inconnu : ${e.nature}/${e.nom}`);
    return p;
  }

  lister(): Promise<readonly ElementRef[]> {
    return Promise.resolve(
      (['noms', 'secrets', 'configuration'] as const)
        .filter((n) => this.documents[n] !== undefined)
        .map((n): ElementRef => ({ nature: n, nom: n })),
    );
  }
  exporter(e: ElementRef): Promise<Uint8Array> {
    return this.porte(e).exporter();
  }
  restaurer(e: ElementRef, octets: Uint8Array, cible: CibleRestauration): Promise<void> {
    return this.porte(e).restaurer(octets, cible);
  }
  async verifier(e: ElementRef, clair: Uint8Array, cible: CibleRestauration): Promise<VerificationElement> {
    return { element: e.nom, ...(await this.porte(e).verifier(clair, cible)) };
  }
  async nettoyer(e: ElementRef, cible: CibleRestauration): Promise<void> {
    await this.porte(e).nettoyer?.(cible);
  }
}

/**
 * Secrets livrés sous forme de fichiers (dossier monté depuis un Secret, ou déposé par SOPS) : `<nom>` → contenu.
 * Exporté en JSON déterministe (contenu en base64) ; recréé en 0600 ; la restauration à l'origine REMPLACE le dossier.
 * Le contenu ne quitte jamais le moteur en clair : il est chiffré (age) comme tout élément avant le dépôt (BAK-04).
 */
export function secretsDossier(dossier: string): PorteDocument {
  const cibleDe = (c: CibleRestauration): string => {
    if (c.lieu === 'origine') return dossier;
    if (!/^[a-z0-9_]{1,30}$/.test(c.espace)) throw new Error('espace isolé invalide');
    return `${dossier}.isole-${c.espace}`;
  };
  const lire = (d: string): Record<string, string> => {
    const r: Record<string, string> = {};
    if (!existsSync(d)) return r;
    for (const f of readdirSync(d).sort()) {
      const chemin = join(d, f);
      if (statSync(chemin).isFile()) r[f] = readFileSync(chemin).toString('base64');
    }
    return r;
  };
  return {
    exporter: () => Promise.resolve(jsonCanonique(lire(dossier))),
    restaurer: (octets, cible) => {
      const dest = cibleDe(cible);
      const doc = JSON.parse(new TextDecoder().decode(octets)) as Record<string, string>;
      rmSync(dest, { recursive: true, force: true });
      mkdirSync(dest, { recursive: true, mode: 0o700 });
      for (const [nom, b64] of Object.entries(doc)) {
        if (!/^[A-Za-z0-9_.-]{1,120}$/.test(nom) || nom === '.' || nom === '..')
          return Promise.reject(new Error(`nom de secret invalide : ${nom}`));
        writeFileSync(join(dest, nom), Buffer.from(b64, 'base64'), { mode: 0o600 });
      }
      return Promise.resolve();
    },
    verifier: (octets, cible) => {
      const ok = sha256(jsonCanonique(lire(cibleDe(cible)))) === sha256(octets);
      return Promise.resolve({
        conforme: ok,
        detail: ok ? 'fichiers identiques à la sauvegarde' : 'fichiers différents de la sauvegarde',
      });
    },
    nettoyer: (cible) => {
      if (cible.lieu === 'isole') rmSync(cibleDe(cible), { recursive: true, force: true });
      return Promise.resolve();
    },
  };
}

/** JSON à clés triées : la même donnée donne les mêmes octets (donc la même somme). */
export function jsonCanonique(v: unknown): Uint8Array {
  const trier = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(trier)
      : x !== null && typeof x === 'object'
        ? Object.fromEntries(
            Object.entries(x as Record<string, unknown>)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, val]) => [k, trier(val)]),
          )
        : x;
  return new TextEncoder().encode(JSON.stringify(trier(v)));
}

/** Registre de la plateforme (noms, configuration) : exporté de la base, jamais réécrit par une restauration. */
export class RegistreApplication {
  constructor(
    private readonly pool: pg.Pool,
    private readonly applicationId: string,
  ) {}

  /** BAK-03 « noms » : le nom réservé, son titulaire et ses enregistrements DNS. */
  porteNoms(): PorteDocument {
    return this.porte(async () => {
      const r = await this.pool.query<Record<string, unknown>>(
        `SELECT a.identifiant_technique, a.nom AS nom_application, a.domaine, n.etiquette, x.nom AS extension, n.etat, n.titulaire_id
           FROM applications a JOIN noms n ON n.id = a.nom_id JOIN extensions x ON x.id = n.extension_id
          WHERE a.id = $1`,
        [this.applicationId],
      );
      if (r.rows[0] === undefined) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
      const e = await this.pool.query<Record<string, unknown>>(
        `SELECT e.sous_domaine, e.type, e.valeur, e.priorite, e.ttl FROM enregistrements_dns e
           JOIN applications a ON a.nom_id = e.nom_id WHERE a.id = $1 ORDER BY e.sous_domaine, e.type, e.valeur`,
        [this.applicationId],
      );
      return { nom: r.rows[0], enregistrements: e.rows };
    }, 'noms');
  }

  /** BAK-03 « configuration » : classe, domaine et manifeste validé de l'application. */
  porteConfiguration(): PorteDocument {
    return this.porte(async () => {
      const r = await this.pool.query<Record<string, unknown>>(
        'SELECT identifiant_technique, classe, domaine, manifeste FROM applications WHERE id = $1',
        [this.applicationId],
      );
      if (r.rows[0] === undefined) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
      return r.rows[0];
    }, 'configuration');
  }

  /**
   * Restauration : le registre est la source de vérité (INV-05), il n'est jamais réécrit par une restauration
   * d'application. À l'origine, le document est COMPARÉ à l'état courant (écart : refus explicite) ; dans un espace
   * isolé, rien n'est écrit dans le registre (le document n'est que vérifié).
   */
  private porte(lire: () => Promise<unknown>, nature: string): PorteDocument {
    const comparer = async (octets: Uint8Array): Promise<boolean> =>
      sha256(jsonCanonique(await lire())) === sha256(octets);
    return {
      exporter: async () => jsonCanonique(await lire()),
      restaurer: async (octets, cible) => {
        if (cible.lieu === 'isole') return;
        if (!(await comparer(octets)))
          throw new ErreurMetier(
            'RESTORE_REGISTRY_DIVERGENT',
            409,
            `${nature} : le registre diffère de la sauvegarde ; la restauration ne réécrit pas le registre (INV-05)`,
          );
      },
      verifier: async (octets) => {
        const ok = await comparer(octets);
        return { conforme: ok, detail: ok ? `${nature} identique au registre` : `${nature} différent du registre` };
      },
    };
  }
}

export interface RapportRestauration {
  readonly sauvegarde: string;
  readonly cible: CibleRestauration;
  readonly restaures: readonly string[];
  readonly ignores: readonly string[];
  readonly verifications: readonly VerificationElement[];
  readonly conforme: boolean;
}

interface LigneElement {
  nature: NatureElement;
  nom: string;
  cle_depot: string;
  sha256_clair: string;
  sha256_chiffre: string;
}

/**
 * BAK-03 : restaure TOUT le sujet (application ou donnée de plateforme) d'une sauvegarde réussie (la dernière si aucune n'est désignée), puis
 * contrôle chaque élément. `nettoyer` retire l'espace isolé après le contrôle (exercices de restauration, BAK-06).
 */
export async function restaurerSujet(
  m: MoteurSauvegardes,
  source: SourceVerifiable,
  o: {
    sujet: Sujet;
    sauvegardeId?: string;
    cible: CibleRestauration;
    auteur: string;
    nettoyer?: boolean;
  },
): Promise<RapportRestauration> {
  const sujet = o.sujet;
  const s = await m.pool.query<{ id: string; etat: string; sujet: string }>(
    o.sauvegardeId === undefined
      ? "SELECT id, etat, sujet FROM sauvegardes WHERE sujet = $1 AND etat = 'REUSSIE' ORDER BY fin DESC, id DESC LIMIT 1"
      : 'SELECT id, etat, sujet FROM sauvegardes WHERE id = $2 AND sujet = $1',
    o.sauvegardeId === undefined ? [sujet] : [sujet, o.sauvegardeId],
  );
  const sauvegarde = s.rows[0];
  if (sauvegarde === undefined) throw new ErreurMetier('BACKUP_NOT_FOUND', 404, 'sauvegarde introuvable');
  if (sauvegarde.etat !== 'REUSSIE')
    throw new ErreurMetier('BACKUP_NOT_RESTORABLE', 409, `sauvegarde à l'état ${sauvegarde.etat}`);
  if (m.identite === undefined)
    throw new ErreurMetier(
      'RESTORE_KEY_UNAVAILABLE',
      503,
      'identité de restauration non fournie par le site de sauvegarde',
    );
  const tous = (
    await m.pool.query<LigneElement>(
      'SELECT nature, nom, cle_depot, sha256_clair, sha256_chiffre FROM elements_sauvegarde WHERE sauvegarde_id = $1',
      [sauvegarde.id],
    )
  ).rows;
  const ignores = tous.filter((e) => e.nature === 'base-physique').map((e) => e.nom);
  const choisis = tous
    .filter((e) => e.nature !== 'base-physique')
    .sort((a, b) => ORDRE_NATURES.indexOf(a.nature) - ORDRE_NATURES.indexOf(b.nature) || a.nom.localeCompare(b.nom));
  if (choisis.length === 0) throw new ErreurMetier('BACKUP_ELEMENT_NOT_FOUND', 404, 'aucun élément restaurable');
  const identite = await m.identite();
  // Lecture, contrôle et déchiffrement de TOUT avant la première écriture.
  const prets: { e: LigneElement; clair: Uint8Array }[] = [];
  for (const e of choisis) {
    const objet = await m.depot.lire(e.cle_depot);
    if (objet === null) throw new ErreurMetier('BACKUP_OBJECT_MISSING', 410, `objet absent du dépôt : ${e.cle_depot}`);
    if (sha256(objet) !== e.sha256_chiffre)
      throw new ErreurMetier('BACKUP_CORRUPTED', 422, `somme de contrôle différente : ${e.cle_depot}`);
    const clair = await m.chiffreur.dechiffrer(objet, identite);
    if (sha256(clair) !== e.sha256_clair)
      throw new ErreurMetier('BACKUP_CORRUPTED', 422, `somme du clair différente : ${e.cle_depot}`);
    prets.push({ e, clair });
  }
  // Faisabilité de CHAQUE élément avant la première écriture (un instantané purgé, un espace déjà pris…).
  for (const { e, clair } of prets) await source.controler?.({ nature: e.nature, nom: e.nom }, clair, o.cible);
  const verifications: VerificationElement[] = [];
  try {
    for (const { e, clair } of prets) await source.restaurer({ nature: e.nature, nom: e.nom }, clair, o.cible);
    for (const { e, clair } of prets) {
      try {
        verifications.push(await source.verifier({ nature: e.nature, nom: e.nom }, clair, o.cible));
      } catch (err) {
        verifications.push({
          element: e.nom,
          conforme: false,
          detail: `contrôle impossible : ${err instanceof Error ? err.message.slice(0, 200) : 'erreur'}`,
        });
      }
    }
  } finally {
    if (o.nettoyer === true && o.cible.lieu === 'isole')
      for (const { e } of prets)
        await source.nettoyer?.({ nature: e.nature, nom: e.nom }, o.cible).catch(() => undefined);
  }
  const rapport: RapportRestauration = {
    sauvegarde: sauvegarde.id,
    cible: o.cible,
    restaures: prets.map((p) => p.e.nom),
    ignores,
    verifications,
    conforme: verifications.length === prets.length && verifications.every((v) => v.conforme),
  };
  await transaction(m.pool, (c) =>
    auditer(c, {
      auteur: o.auteur,
      action: 'sauvegarde.restaurer_application',
      ressource: `sauvegarde/${sauvegarde.id}`,
      apres: { elements: rapport.restaures, cible: o.cible.lieu, conforme: rapport.conforme },
    }),
  );
  return rapport;
}

/** BAK-03 : restauration complète d'une application (voir `restaurerSujet`). */
export const restaurerApplication = (
  m: MoteurSauvegardes,
  source: SourceVerifiable,
  o: { applicationId: string; sauvegardeId?: string; cible: CibleRestauration; auteur: string; nettoyer?: boolean },
): Promise<RapportRestauration> =>
  restaurerSujet(m, source, {
    sujet: `application:${o.applicationId}`,
    ...(o.sauvegardeId !== undefined ? { sauvegardeId: o.sauvegardeId } : {}),
    cible: o.cible,
    auteur: o.auteur,
    ...(o.nettoyer !== undefined ? { nettoyer: o.nettoyer } : {}),
  });
