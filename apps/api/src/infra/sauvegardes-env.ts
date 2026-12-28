import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import type pg from 'pg';
import { ErreurMetier } from '../domaine/erreurs.js';
import type { EmettreAlerte } from '../domaine/pki.js';
import { ChiffreurAge } from '../domaine/sauvegardes-chiffrement.js';
import type { MoteurExercices } from '../domaine/sauvegardes-exercices.js';
import { SourceRestic, type JeuDonnees } from '../domaine/sauvegardes-restic.js';
import {
  combinerVerifiables,
  RegistreApplication,
  secretsDossier,
  SourceDocuments,
  sourcePostgresqlVerifiable,
  type PorteDocument,
  type SourceVerifiable,
} from '../domaine/sauvegardes-restauration.js';
import { dossiersVerifiables, executerLocal, SourceDossiers } from '../domaine/sauvegardes-sources.js';
import type { MoteurSauvegardes, PorteSources, Sujet } from '../domaine/sauvegardes.js';
import type { CleS3 } from '../domaine/urls-presignees.js';
import { DepotGarage } from './depot-garage.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * T3-03 (BAK-01, BAK-02, BAK-04, BAK-08) : service de sauvegarde, lu de l'ENVIRONNEMENT. Aucune valeur par défaut
 * n'est inventée pour ce qui désigne le site de sauvegarde, sa clé ou le destinataire du chiffrement :
 *
 *  - aucune variable `SOUVERAIN_SAUVEGARDES_*` : service NON configuré, explicitement (les routes répondent 503, la
 *    suppression d'une application est refusée faute de sauvegarde finale) ; rien n'est jamais réussi « à moitié » ;
 *  - au moins une posée : les obligatoires le sont toutes, sinon le démarrage est REFUSÉ (échec fermé).
 *
 * Variables (aucune clé privée dans l'environnement ; les clés sont dans des fichiers montés depuis un Secret) :
 *  - SOUVERAIN_SAUVEGARDES_S3 : URL de l'API S3 du site de sauvegarde (Garage, ADR-42) ;
 *  - SOUVERAIN_SAUVEGARDES_REGION : région S3 ;
 *  - SOUVERAIN_SAUVEGARDES_COMPARTIMENT : compartiment du site de sauvegarde (créé par l'exploitation) ;
 *  - SOUVERAIN_SAUVEGARDES_CLE : fichier JSON `{ "id": "GK…", "secret": "<64 hexadécimaux>" }` de la clé de dépôt
 *    (écriture sans suppression, E-25 §3) ;
 *  - SOUVERAIN_SAUVEGARDES_DESTINATAIRE : clé PUBLIQUE age (`age1…`) : seule chose que la grappe détient (E-25 §1) ;
 *  - SOUVERAIN_SAUVEGARDES_SOURCES : fichier JSON des données à sauvegarder (voir `lireSources`) ;
 *  - SOUVERAIN_SAUVEGARDES_IDENTITE (facultative) : fichier de l'identité age de restauration, fourni par le site de
 *    sauvegarde au moment voulu ; lu SEULEMENT à chaque restauration, jamais gardé ni journalisé. Absent ou illisible :
 *    toute restauration est refusée (503 RESTORE_KEY_UNAVAILABLE) ;
 *  - SOUVERAIN_SAUVEGARDES_INTERVALLE_S (facultative) : période de la tâche de fond, 1 à 3600 s (60 s par défaut) ;
 *  - SOUVERAIN_SAUVEGARDES_EXERCICES_INTERVALLE_S (facultative) : période de la tâche des exercices de restauration
 *    (BAK-06, T3-04), 1 à 3600 s (300 s par défaut). Les exercices sont actifs dès que le service l'est : ils
 *    restaurent dans un espace isolé avec l'identité de restauration (sans elle, chaque exercice ÉCHOUE et alerte) ;
 *  - SOUVERAIN_SAUVEGARDES_SITES (facultative) : sites dont la perte est exercée chaque semestre, séparés par des
 *    virgules (noms techniques). Absente : aucune obligation d'exercice de perte de site, aucune alerte ;
 *  - SOUVERAIN_SAUVEGARDES_ECHANTILLON (facultative) : fraction du parc restaurée chaque semaine, ]0 ; 1] (défaut du
 *    moteur : 10 %, valeur posée sans source, décision du MOA).
 *
 * Le binaire `age` doit être dans le PATH du processus (sa version est à figer dans versions.lock : décision du MOA).
 * NON CÂBLÉ ICI : archivage des journaux (WAL) par grappe (BAK-07), volumes et objets (restic), MariaDB.
 */
export const PREFIXE_VARIABLES_SAUVEGARDES = 'SOUVERAIN_SAUVEGARDES_';

const requise = (env: Env, nom: string): string => {
  const v = env[nom];
  if (v === undefined || v === '') throw new Error(`variable d'environnement requise : ${nom}`);
  return v;
};

const urlHttp = (nom: string, v: string): string => {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`${nom} : URL attendue`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`${nom} : http ou https attendu`);
  return u.origin;
};

function lireJson(nom: string, fichier: string): unknown {
  try {
    return JSON.parse(readFileSync(fichier, 'utf8'));
  } catch (e) {
    throw new Error(`${nom} illisible : ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
}

function lireCle(fichier: string): CleS3 {
  const brut = lireJson('SOUVERAIN_SAUVEGARDES_CLE', fichier);
  const o = (typeof brut === 'object' && brut !== null ? brut : {}) as Record<string, unknown>;
  const { id, secret } = o;
  if (
    typeof id !== 'string' ||
    !/^GK[0-9a-f]+$/.test(id) ||
    typeof secret !== 'string' ||
    !/^[0-9a-f]{64}$/.test(secret)
  )
    throw new Error('SOUVERAIN_SAUVEGARDES_CLE : identifiant GK… et secret de 64 caractères hexadécimaux requis');
  return { id, secret };
}

const NOM_SOURCES = 'SOUVERAIN_SAUVEGARDES_SOURCES';
const TECHNIQUE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const absolu = (v: unknown): v is string => typeof v === 'string' && v.startsWith('/') && !v.includes('\0');

interface EntreeSources {
  readonly commande?: readonly string[];
  readonly bases: readonly string[];
  readonly grappePhysique?: string;
  readonly dossiers: Readonly<Record<string, string>>;
  /** Volumes et objets sauvegardés par restic (BAK-03, BAK-05) ; `commande` exécute restic là où vit la donnée. */
  readonly restic?: { readonly etiquette: string; readonly jeux: readonly JeuDonnees[] };
  /** Dossier des secrets de l'application (fichiers), sauvegardé chiffré et restauré à l'origine (BAK-03). */
  readonly secrets?: string;
  /** Application : noms et configuration du registre de la plateforme, sauvegardés et comparés à la restauration. */
  readonly registre?: boolean;
}

function jeuxRestic(chemin: string, v: unknown): NonNullable<EntreeSources['restic']> {
  const o = (typeof v === 'object' && v !== null && !Array.isArray(v) ? v : undefined) as
    Record<string, unknown> | undefined;
  if (o === undefined) throw new Error(`${NOM_SOURCES} : ${chemin}.restic : objet attendu`);
  const etiquette = o['etiquette'];
  const jeux = o['jeux'];
  if (typeof etiquette !== 'string' || !/^[A-Za-z0-9_.-]{1,120}$/.test(etiquette))
    throw new Error(`${NOM_SOURCES} : ${chemin}.restic.etiquette invalide`);
  if (!Array.isArray(jeux) || jeux.length === 0)
    throw new Error(`${NOM_SOURCES} : ${chemin}.restic.jeux : tableau non vide attendu`);
  return {
    etiquette,
    jeux: jeux.map((j: unknown): JeuDonnees => {
      const x = (typeof j === 'object' && j !== null ? j : {}) as Record<string, unknown>;
      if (
        (x['nature'] !== 'volume' && x['nature'] !== 'objets') ||
        typeof x['nom'] !== 'string' ||
        !absolu(x['chemin'])
      )
        throw new Error(
          `${NOM_SOURCES} : ${chemin}.restic.jeux : { nature: volume|objets, nom, chemin absolu } attendu`,
        );
      return { nature: x['nature'], nom: x['nom'], chemin: x['chemin'] };
    }),
  };
}

function entree(chemin: string, v: unknown): EntreeSources {
  const o = (typeof v === 'object' && v !== null && !Array.isArray(v) ? v : undefined) as
    Record<string, unknown> | undefined;
  if (o === undefined) throw new Error(`${NOM_SOURCES} : ${chemin} : objet attendu`);
  const inconnus = Object.keys(o).filter(
    (k) => !['commande', 'bases', 'grappePhysique', 'dossiers', 'restic', 'secrets', 'registre'].includes(k),
  );
  if (inconnus.length > 0) throw new Error(`${NOM_SOURCES} : ${chemin} : clé inconnue « ${inconnus[0] ?? ''} »`);
  const commande = o['commande'];
  if (
    commande !== undefined &&
    (!Array.isArray(commande) ||
      commande.length === 0 ||
      !commande.every((x): x is string => typeof x === 'string' && x !== '') ||
      !absolu(commande[0]))
  )
    throw new Error(`${NOM_SOURCES} : ${chemin}.commande : tableau de chaînes, binaire en chemin absolu`);
  const bases = o['bases'] ?? [];
  if (!Array.isArray(bases) || !bases.every((x): x is string => typeof x === 'string'))
    throw new Error(`${NOM_SOURCES} : ${chemin}.bases : tableau de noms attendu`);
  const grappe = o['grappePhysique'];
  if (grappe !== undefined && (typeof grappe !== 'string' || !TECHNIQUE.test(grappe)))
    throw new Error(`${NOM_SOURCES} : ${chemin}.grappePhysique invalide`);
  const dossiers: unknown = o['dossiers'] ?? {};
  if (
    typeof dossiers !== 'object' ||
    dossiers === null ||
    Array.isArray(dossiers) ||
    !Object.values(dossiers).every(absolu)
  )
    throw new Error(`${NOM_SOURCES} : ${chemin}.dossiers : nom → chemin absolu attendu`);
  const restic = o['restic'] === undefined ? undefined : jeuxRestic(chemin, o['restic']);
  const secrets = o['secrets'];
  if (secrets !== undefined && !absolu(secrets))
    throw new Error(`${NOM_SOURCES} : ${chemin}.secrets : chemin absolu attendu`);
  const registre = o['registre'];
  if (registre !== undefined && typeof registre !== 'boolean')
    throw new Error(`${NOM_SOURCES} : ${chemin}.registre : booléen attendu`);
  if ((bases.length > 0 || grappe !== undefined || restic !== undefined) && commande === undefined)
    throw new Error(`${NOM_SOURCES} : ${chemin} : « commande » requise pour des bases PostgreSQL ou restic`);
  if (
    bases.length === 0 &&
    grappe === undefined &&
    Object.keys(dossiers).length === 0 &&
    restic === undefined &&
    secrets === undefined &&
    registre !== true
  )
    throw new Error(`${NOM_SOURCES} : ${chemin} : rien à sauvegarder`);
  return {
    ...(commande !== undefined ? { commande } : {}),
    bases,
    ...(grappe !== undefined ? { grappePhysique: grappe } : {}),
    dossiers: dossiers as Record<string, string>,
    ...(restic !== undefined ? { restic } : {}),
    ...(secrets !== undefined ? { secrets } : {}),
    ...(registre === true ? { registre } : {}),
  };
}

interface ConfigSources {
  readonly applications: ReadonlyMap<string, EntreeSources>;
  readonly plateforme: ReadonlyMap<string, EntreeSources>;
}

/**
 * Source d'un sujet, sauvegardable ET contrôlable (BAK-03, BAK-06) : bases PostgreSQL, dossiers, volumes et objets
 * restic, secrets (fichiers), noms et configuration du registre (applications). C'est la MÊME source qui sauvegarde et
 * qui restaure : un élément sauvegardé est toujours restaurable et contrôlable.
 */
function sourceDe(
  chemin: string,
  e: EntreeSources,
  pool: pg.Pool | undefined,
  applicationId?: string,
): SourceVerifiable {
  const parts: SourceVerifiable[] = [];
  try {
    const commande = e.commande ?? [];
    const exec = {
      executer: (argv: readonly string[], entree?: Uint8Array) => executerLocal([...commande, ...argv], entree),
    };
    if (e.bases.length > 0 || e.grappePhysique !== undefined)
      parts.push(sourcePostgresqlVerifiable(exec, e.bases, e.grappePhysique));
    if (Object.keys(e.dossiers).length > 0) parts.push(dossiersVerifiables(new SourceDossiers(e.dossiers)));
    if (e.restic !== undefined) parts.push(new SourceRestic(exec, e.restic.jeux, e.restic.etiquette));
    const documents: Partial<Record<'secrets' | 'configuration' | 'noms', PorteDocument>> = {};
    if (e.secrets !== undefined) documents.secrets = secretsDossier(e.secrets);
    if (e.registre === true && pool !== undefined && applicationId !== undefined) {
      const r = new RegistreApplication(pool, applicationId);
      documents.noms = r.porteNoms();
      documents.configuration = r.porteConfiguration();
    }
    if (Object.keys(documents).length > 0) parts.push(new SourceDocuments(documents));
  } catch (err) {
    throw new Error(`${NOM_SOURCES} : ${chemin} : ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  return combinerVerifiables(...parts);
}

/**
 * Fichier JSON des données à sauvegarder :
 * `{ "applications": { "<identifiant technique>": ENTREE }, "plateforme": { "supervision": ENTREE, "registre-images": ENTREE } }`
 * où ENTREE = `{ "commande": ["/chemin/absolu", …], "bases": ["nom"], "grappePhysique": "g1", "dossiers": { "nom": "/chemin" } }`.
 * `commande` est le préfixe qui exécute pg_dump, pg_restore… là où vit la donnée (par exemple l'exécution dans le pod
 * PostgreSQL) ; il est obligatoire pour des bases. Une application absente du fichier échoue à sa sauvegarde (alerte
 * BAK-07) : jamais de succès sans donnée.
 */
function lireSources(fichier: string): ConfigSources {
  const brut = lireJson(NOM_SOURCES, fichier);
  if (typeof brut !== 'object' || brut === null || Array.isArray(brut))
    throw new Error(`${NOM_SOURCES} : objet JSON attendu`);
  const o = brut as Record<string, unknown>;
  const inconnus = Object.keys(o).filter((k) => k !== 'applications' && k !== 'plateforme');
  if (inconnus.length > 0) throw new Error(`${NOM_SOURCES} : clé inconnue « ${inconnus[0] ?? ''} »`);
  const dict = (nom: string): [string, unknown][] => {
    const v: unknown = o[nom] ?? {};
    if (typeof v !== 'object' || v === null || Array.isArray(v))
      throw new Error(`${NOM_SOURCES} : ${nom} : objet attendu`);
    return Object.entries(v);
  };
  const applications = new Map<string, EntreeSources>();
  for (const [technique, v] of dict('applications')) {
    if (!TECHNIQUE.test(technique))
      throw new Error(`${NOM_SOURCES} : application « ${technique.slice(0, 64)} » invalide`);
    const e = entree(`applications.${technique}`, v);
    sourceDe(`applications.${technique}`, e, undefined); // valide la configuration au démarrage
    applications.set(technique, e);
  }
  const plateforme = new Map<string, EntreeSources>();
  for (const [nom, v] of dict('plateforme')) {
    if (nom !== 'supervision' && nom !== 'registre-images')
      throw new Error(
        `${NOM_SOURCES} : plateforme.${nom.slice(0, 64)} : « supervision » ou « registre-images » attendu`,
      );
    const e = entree(`plateforme.${nom}`, v);
    if (e.registre === true)
      throw new Error(`${NOM_SOURCES} : plateforme.${nom} : « registre » ne vaut que pour une application`);
    sourceDe(`plateforme.${nom}`, e, undefined);
    plateforme.set(nom, e);
  }
  return { applications, plateforme };
}

/** Sources relues quand le fichier change (une application créée plus tard y est ajoutée sans redémarrage). */
class SourcesDeProduction implements PorteSources {
  private courant: ConfigSources;
  private mtime: number;
  constructor(
    private readonly pool: pg.Pool,
    private readonly fichier: string,
    initial: ConfigSources,
  ) {
    this.courant = initial;
    this.mtime = statSync(fichier).mtimeMs;
  }

  private actuel(): ConfigSources {
    const m = statSync(this.fichier).mtimeMs;
    if (m !== this.mtime) {
      this.courant = lireSources(this.fichier);
      this.mtime = m;
    }
    return this.courant;
  }

  async pour(sujet: Sujet): Promise<SourceVerifiable | undefined> {
    const c = this.actuel();
    if (sujet.startsWith('plateforme:')) {
      const e = c.plateforme.get(sujet.slice('plateforme:'.length));
      return e === undefined ? undefined : sourceDe(sujet, e, this.pool);
    }
    const id = sujet.slice('application:'.length);
    const r = await this.pool.query<{ identifiant_technique: string }>(
      'SELECT identifiant_technique FROM applications WHERE id = $1',
      [id],
    );
    const technique = r.rows[0]?.identifiant_technique;
    const e = technique === undefined ? undefined : c.applications.get(technique);
    return e === undefined ? undefined : sourceDe(sujet, e, this.pool, id);
  }
}

const IDENTITE = /^AGE-SECRET-KEY-[0-9A-Z]+$/m;

export interface SauvegardesConfigurees {
  readonly intervalleMs: number;
  /** Période de la tâche des exercices de restauration (BAK-06). */
  readonly exercicesIntervalleMs: number;
  /** Moteur des exercices (BAK-06) : le moteur de sauvegarde + sources contrôlables, sites et échantillon configurés. */
  creerExercices(moteur: MoteurSauvegardes): MoteurExercices;
  /** Construit le moteur sur le pool applicatif ; `alerter` reçoit les alertes (BAK-07). */
  creer(pool: pg.Pool, alerter?: EmettreAlerte): MoteurSauvegardes;
}

export function sauvegardesDeLEnvironnement(env: Env): SauvegardesConfigurees | undefined {
  const posees = Object.keys(env).filter((k) => k.startsWith(PREFIXE_VARIABLES_SAUVEGARDES) && (env[k] ?? '') !== '');
  if (posees.length === 0) return undefined;
  const s3 = urlHttp('SOUVERAIN_SAUVEGARDES_S3', requise(env, 'SOUVERAIN_SAUVEGARDES_S3'));
  const region = requise(env, 'SOUVERAIN_SAUVEGARDES_REGION');
  const compartiment = requise(env, 'SOUVERAIN_SAUVEGARDES_COMPARTIMENT');
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/.test(compartiment))
    throw new Error('SOUVERAIN_SAUVEGARDES_COMPARTIMENT : nom de compartiment invalide');
  const cle = lireCle(requise(env, 'SOUVERAIN_SAUVEGARDES_CLE'));
  const destinataire = requise(env, 'SOUVERAIN_SAUVEGARDES_DESTINATAIRE');
  if (!/^age1[0-9a-z]{58}$/.test(destinataire))
    throw new Error('SOUVERAIN_SAUVEGARDES_DESTINATAIRE : clé publique age (age1…) attendue');
  const fichierSources = requise(env, NOM_SOURCES);
  const sources = lireSources(fichierSources);
  const brutIntervalle = env['SOUVERAIN_SAUVEGARDES_INTERVALLE_S'];
  const secondes = brutIntervalle === undefined || brutIntervalle === '' ? 60 : Number(brutIntervalle);
  if (!Number.isInteger(secondes) || secondes < 1 || secondes > 3600)
    throw new Error('SOUVERAIN_SAUVEGARDES_INTERVALLE_S : entier entre 1 et 3600');
  const brutExercices = env['SOUVERAIN_SAUVEGARDES_EXERCICES_INTERVALLE_S'];
  const secondesExercices = brutExercices === undefined || brutExercices === '' ? 300 : Number(brutExercices);
  if (!Number.isInteger(secondesExercices) || secondesExercices < 1 || secondesExercices > 3600)
    throw new Error('SOUVERAIN_SAUVEGARDES_EXERCICES_INTERVALLE_S : entier entre 1 et 3600');
  const brutSites = env['SOUVERAIN_SAUVEGARDES_SITES'];
  const sites = brutSites === undefined || brutSites === '' ? [] : brutSites.split(',').map((x) => x.trim());
  if (!sites.every((x) => TECHNIQUE.test(x)) || new Set(sites).size !== sites.length)
    throw new Error('SOUVERAIN_SAUVEGARDES_SITES : noms techniques distincts séparés par des virgules');
  const brutEchantillon = env['SOUVERAIN_SAUVEGARDES_ECHANTILLON'];
  const echantillon = brutEchantillon === undefined || brutEchantillon === '' ? undefined : Number(brutEchantillon);
  if (echantillon !== undefined && !(echantillon > 0 && echantillon <= 1))
    throw new Error('SOUVERAIN_SAUVEGARDES_ECHANTILLON : fraction dans ]0 ; 1]');
  const fichierIdentite = env['SOUVERAIN_SAUVEGARDES_IDENTITE'];
  if (spawnSync('age', ['--version'], { stdio: 'ignore' }).status !== 0)
    throw new Error('SOUVERAIN_SAUVEGARDES_* posées sans le binaire « age » dans le PATH (BAK-04)');

  const identite =
    fichierIdentite === undefined || fichierIdentite === ''
      ? undefined
      : (): Promise<string> => {
          let texte: string;
          try {
            texte = readFileSync(fichierIdentite, 'utf8');
          } catch {
            return Promise.reject(
              new ErreurMetier('RESTORE_KEY_UNAVAILABLE', 503, 'identité de restauration non fournie par le site'),
            );
          }
          const m = IDENTITE.exec(texte);
          return m === null
            ? Promise.reject(new ErreurMetier('RESTORE_KEY_UNAVAILABLE', 503, 'identité de restauration invalide'))
            : Promise.resolve(m[0]);
        };

  return {
    intervalleMs: secondes * 1000,
    exercicesIntervalleMs: secondesExercices * 1000,
    creerExercices: (moteur) => {
      const porte = moteur.sources;
      if (!(porte instanceof SourcesDeProduction))
        throw new Error('moteur de sauvegarde étranger à cette configuration');
      return {
        ...moteur,
        verifiables: { pour: (sujet) => porte.pour(sujet) },
        sites,
        ...(echantillon !== undefined ? { fractionEchantillon: echantillon } : {}),
      };
    },
    creer: (pool, alerter) => ({
      pool,
      depot: new DepotGarage({ base: s3, region, compartiment, acces: cle }),
      chiffreur: new ChiffreurAge(),
      destinataire,
      ...(identite !== undefined ? { identite } : {}),
      sources: new SourcesDeProduction(pool, fichierSources, sources),
      sujetsPlateforme: [...sources.plateforme.keys()] as ('supervision' | 'registre-images')[],
      ...(alerter !== undefined ? { alerter } : {}),
    }),
  };
}
