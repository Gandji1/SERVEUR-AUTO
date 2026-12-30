import {
  appliquer,
  MACHINES,
  validerManifeste,
  type Erreur,
  type Manifeste,
  type Quotas,
} from '@souverainnet/contracts';
import { isIPv6 } from 'node:net';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { AnalyseurAntivirus } from './antivirus.js';
import { transaction, type Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { verifierChaine, type ChaineConstruction, type PreuveChaine } from './construction.js';
import {
  attendrePret,
  compteDe,
  espaceDe,
  identifiantTechnique,
  NOM_CHARGE,
  objetsCharge,
  objetsEspace,
  type OptionsCharge,
  type PorteDonnees,
  type PorteEspaces,
} from './deploiement.js';
import { ErreurMetier } from './erreurs.js';
import { exigerDebitAdmis } from './mesures-montantes.js';
import { attribuer, changerNom, reserver } from './noms.js';
import type { Contexte } from './organisations.js';
import {
  analyserSite,
  controlerSite,
  inventaireSite,
  preparerFichiersSite,
  publierSite,
  type FichierSite,
  type PorteSites,
  type RefusSite,
} from './site-statique.js';
import type { AccesPresigne, DepotQuarantaine } from './envoi-presigne.js';
import { resoudreSourceGit, type PorteConstructions } from './construction-git.js';
import {
  analyserSource,
  controlerArchiveDeposee,
  exigerImageDeLOrganisation,
  lireArchiveZip,
  LIMITES_ARCHIVE_DEFAUT,
  type LimitesArchive,
  type PorteArchives,
  type SourceAnalysee,
} from './source-deploiement.js';
import { creerTache, type Executant } from './taches.js';
import { activerPaire, ouvrirPaire, paireActive } from './paire-code-base.js';
import { exigerQuotasOrganisation } from './quotas-organisation.js';

/**
 * T2-11 — moteur de déploiement (APP-01, APP-02, APP-03, APP-05, APP-06). Tranche verticale : création,
 * mise à jour progressive avec retour arrière automatique, actions de cycle de vie, sur la grappe de la région.
 * L'état d'une application suit contracts/machines/application.json (INV-05).
 */
/**
 * APP-03, ADR-20 : service statique mutualisé (Garage en mode site web + route de passerelle). Sans lui, un site
 * statique est refusé en 501 : rien n'est jamais servi « à moitié ».
 */
export interface PorteStatique {
  readonly sites: PorteSites;
  /** Zone de QUARANTAINE : l'archive déposée par URL présignée y attend son contrôle (clé : cleArchive). */
  readonly quarantaine: DepotQuarantaine;
  /** SEC-13 : ClamAV (clamd). Absent : tout dépôt est refusé (refus par défaut). */
  readonly analyseur: AnalyseurAntivirus | undefined;
  readonly limites?: LimitesArchive;
  /**
   * Accès présigné à la quarantaine tel que le CLIENT le joint (point d'accès S3 public, clé qui n'a aucun droit sur la
   * zone servie) : sert à délivrer l'URL de dépôt de l'archive (http/sites-statiques.ts). Absent : la route de dépôt
   * répond 501, rien n'est signé.
   */
  readonly acces?: AccesPresigne;
}

/** Clé, en quarantaine, de l'archive désignée par son empreinte SHA-256 (APP-03). */
export const cleArchive = (sha256: string): string => `q/archives/${sha256}`;

export const refuserSite = (r: RefusSite): ErreurMetier => {
  if (r.code === 'VIRUS')
    return new ErreurMetier(
      'ARCHIVE_INFECTED',
      422,
      `SEC-13 : fichier infecté (${r.signature}) : ${r.chemin} ; rien n’est publié`,
    );
  if (r.code === 'ANALYSE_INDISPONIBLE')
    return new ErreurMetier(
      'ANTIVIRUS_UNAVAILABLE',
      503,
      `SEC-13 : analyse impossible (${r.raison}) ; rien n’est publié`,
    );
  return new ErreurMetier('SITE_REFUSED', 422, `APP-03 : site refusé (${JSON.stringify(r)})`);
};

export interface Moteur {
  readonly pool: pg.Pool;
  readonly grappe: PorteEspaces;
  readonly chaine: ChaineConstruction;
  /** Hôte du registre interne, tel que les pods le nomment (APP-03, SEC-11). */
  readonly registreInterne: string;
  readonly quotas: Quotas;
  /** Texte du modèle d'espace de locataire (infra/platform/admission/espace-locataire.yaml). */
  readonly modeleEspace: string;
  readonly options?: OptionsCharge;
  /** Délai d'attente d'une version prête, en ms (APP-01 : accessible en moins de 5 minutes). */
  readonly delaiPretMs?: number;
  readonly donnees?: PorteDonnees;
  /** Magasin des archives ZIP déposées (APP-03) : si présent, l'archive y est validée AVANT toute mise en file. */
  readonly archives?: PorteArchives;
  readonly statique?: PorteStatique;
  /** APP-03 : image construite pour un commit Git (construction-git.ts) ; absent, une source `git` reste refusée (501). */
  readonly constructions?: PorteConstructions;
  /** Région de la passerelle qui sert les sites statiques : le registre porte la route (routes_passerelle). */
  readonly maintenant?: () => Date;
}

export const TACHE_CREATION = 'application.creer';
export const TACHE_MISE_A_JOUR = 'application.mettre_a_jour';
export const TACHE_ACTION = 'application.agir';
export const RETENTION_JOURS = 30;
const DELAI_PRET_DEFAUT_MS = 240_000;

interface LigneApp {
  id: string;
  organisation_id: string;
  nom_id: string;
  identifiant_technique: string;
  nom: string;
  domaine: string;
  classe: string;
  etat: string;
  manifeste: Manifeste;
  version: string;
  maj_le: Date;
}

/** Identifiant (étiquette) de l'organisation : premier segment du dépôt de ses images (APP-03). */
async function identifiantOrganisation(q: Pick<pg.Pool, 'query'>, organisationId: string): Promise<string> {
  const r = await q.query<{ identifiant: string }>(
    'SELECT identifiant FROM organisations WHERE id = $1 AND supprime_le IS NULL',
    [organisationId],
  );
  const l = r.rows[0];
  if (l === undefined) throw new ErreurMetier('ORGANIZATION_NOT_FOUND', 404, 'organisation introuvable');
  return l.identifiant;
}

/** Source IMAGE d'une application, appartenance à l'organisation comprise (jamais l'image d'un autre locataire). */
async function sourceImage(
  q: Pick<pg.Pool, 'query'>,
  registreInterne: string,
  organisationId: string,
  source: unknown,
): Promise<Extract<SourceAnalysee, { type: 'image' }>> {
  const s = analyserSource(source, registreInterne);
  if (s.type !== 'image') throw new ErreurMetier('SOURCE_INVALID', 422, 'source non image');
  exigerImageDeLOrganisation(s, await identifiantOrganisation(q, organisationId));
  return s;
}

/** APP-03 : une source `git` du manifeste devient l'image construite pour ce commit (si le résolveur est branché). */
async function avecSourceResolue(
  c: Client,
  m: Pick<Moteur, 'registreInterne' | 'constructions'>,
  organisationId: string,
  man: Manifeste,
): Promise<Manifeste> {
  const source = man.spec['source'];
  const resolue = await resoudreSourceGit(c, m, organisationId, source);
  return resolue === source ? man : { ...man, spec: { ...man.spec, source: resolue } };
}

/** APP-02 : une seule opération à la fois par application (mise à jour ou action) ; sinon 409 synchrone. */
async function exigerAucuneOperationEnCours(c: Client, applicationId: string): Promise<void> {
  const r = await c.query(
    `SELECT 1 FROM taches WHERE ressource_id = $1 AND type IN ($2, $3) AND etat IN ('EN_FILE', 'EN_COURS', 'COMPENSATION')
      LIMIT 1`,
    [applicationId, TACHE_MISE_A_JOUR, TACHE_ACTION],
  );
  if ((r.rowCount ?? 0) > 0)
    throw new ErreurMetier(
      'OPERATION_IN_PROGRESS',
      409,
      'APP-02 : une opération est déjà en cours sur cette application',
    );
}

const lireApp = async (q: Pick<pg.Pool, 'query'>, id: string, verrou = ''): Promise<LigneApp> => {
  const r = await q.query<LigneApp>(`SELECT * FROM applications WHERE id = $1${verrou}`, [id]);
  const l = r.rows[0];
  if (l === undefined) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
  return l;
};

const lireAppVerrouillee = (c: Client, id: string): Promise<LigneApp> => lireApp(c, id, ' FOR UPDATE');

/**
 * ADM-08 : refuse ce qui remettrait en service une application d'un locataire suspendu. Lecture sans verrou : un
 * verrou sur l'organisation, pris après celui de l'application, croiserait l'ordre de la suspension (organisation
 * puis applications) ; la course qui reste (suspension validée juste après cette lecture) est tranchée par la machine,
 * qui refuse l'exécution d'une action devenue impossible (l'application est alors SUSPENDUE).
 */
async function exigerOrganisationActive(c: Client, organisationId: string): Promise<void> {
  const org = await c.query<{ etat: string }>('SELECT etat FROM organisations WHERE id = $1', [organisationId]);
  if (org.rows[0]?.etat !== 'ACTIVE')
    throw new ErreurMetier('ORGANIZATION_SUSPENDED', 403, 'ADM-08 : organisation suspendue, action refusée');
}

/** Transition de la machine « application » sous verrou de ligne : version, événement et audit (ADM-13). */
export async function changerEtatApplication(
  c: Client,
  x: Contexte,
  id: string,
  evenement: string,
  manifeste?: Manifeste,
): Promise<string> {
  const a = await c.query<LigneApp>('SELECT * FROM applications WHERE id = $1 FOR UPDATE', [id]);
  const l = a.rows[0];
  if (l === undefined) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
  const r = appliquer(MACHINES.application, l.etat, evenement);
  if (!r.ok) throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, r.detail);
  // ADM-08 : reprendre une application en échec la remettrait en service dans un locataire suspendu.
  if (evenement === 'reprendre') await exigerOrganisationActive(c, l.organisation_id);
  const u = await c.query<{ version: string }>(
    `UPDATE applications SET etat = $2, version = version + 1, maj_le = now(),
            manifeste = coalesce($3::jsonb, manifeste) WHERE id = $1 RETURNING version`,
    [id, r.etat, manifeste === undefined ? null : JSON.stringify(manifeste)],
  );
  await enregistrerEvenement(c, {
    agregatType: 'application',
    agregatId: id,
    version: Number(u.rows[0]?.version),
    type: `application.${r.etat.toLowerCase()}`,
    donnees: { avant: l.etat, apres: r.etat, evenement },
    correlation: x.correlation,
    organisationId: l.organisation_id,
  });
  await auditer(c, {
    auteur: x.auteur,
    action: `application.${evenement}`,
    ressource: `application/${id}`,
    avant: { etat: l.etat },
    apres: { etat: r.etat },
  });
  return r.etat;
}

const parametresTache = (x: Contexte, p: Record<string, unknown>): Record<string, unknown> => ({
  ...p,
  demandeur: x.auteur,
  correlation: x.correlation,
});

// ── Demandes (partie synchrone : tout ce qui se détecte avant la mise en file, E-22 §3) ────────────────────

export async function demanderCreation(
  c: Client,
  x: Contexte,
  m: Pick<Moteur, 'quotas' | 'registreInterne' | 'statique' | 'archives' | 'constructions'>,
  organisationId: string,
  document: unknown,
): Promise<{ applicationId: string; tacheId: string }> {
  const erreurs: Erreur[] = validerManifeste(document, { quotas: m.quotas, registreInterne: m.registreInterne });
  if (erreurs.length > 0)
    throw new ErreurMetier(
      'MANIFEST_INVALID',
      422,
      'APP-04 : manifeste refusé',
      erreurs.map((e) => ({ chemin: e.chemin, code: e.code, message: e.message })),
    );
  const man = await avecSourceResolue(c, m, organisationId, document as Manifeste);
  // ADM-08 : un locataire suspendu ne crée rien (les applications qu'il a déjà restent intactes).
  const org = await c.query<{ etat: string }>('SELECT etat FROM organisations WHERE id = $1 AND supprime_le IS NULL', [
    organisationId,
  ]);
  if (org.rows[0]?.etat !== 'ACTIVE')
    throw new ErreurMetier('ORGANIZATION_SUSPENDED', 403, 'ADM-08 : organisation suspendue ou inconnue');
  // Plafonds de protection de l'organisation (inscription ouverte) : nombre d'applications, déploiements par heure.
  await exigerQuotasOrganisation(c, organisationId, 'creation');
  // APP-03 : le manifeste d'une organisation est celui de CETTE organisation, et ses images sont dans SON dépôt.
  const proprietaire = await identifiantOrganisation(c, organisationId);
  if (man.metadata.organization !== proprietaire)
    throw new ErreurMetier(
      'ORGANIZATION_MISMATCH',
      422,
      'APP-03 : metadata.organization doit être l’identifiant de l’organisation qui crée l’application',
    );
  const source = analyserSource(man.spec['source'], m.registreInterne);
  if (source.type === 'image') exigerImageDeLOrganisation(source, proprietaire);
  // APP-03 : une archive est validée AVANT toute mise en file (empreinte, chemins, liens, bombes) quand le magasin
  // d'archives est branché ; la voie du site statique la relit de toute façon en quarantaine.
  if (source.type === 'archive' && m.archives !== undefined) await controlerArchiveDeposee(source, m.archives);
  if ((source.type === 'archive') !== (man.spec.class === 'statique'))
    throw new ErreurMetier(
      'SOURCE_CLASS_MISMATCH',
      422,
      'APP-03 : la classe statique et la source archive vont ensemble',
    );
  if (source.type === 'archive') {
    if (m.statique === undefined)
      throw new ErreurMetier(
        'STATIC_SERVING_NOT_DELIVERED',
        501,
        'APP-03 : le service statique mutualisé n’est pas configuré dans cette région (non vérifié)',
      );
    // Conflit détectable avant la mise en file (E-22 §3) : l'archive désignée doit déjà être en quarantaine.
    const taille = await m.statique.quarantaine.taille(cleArchive(source.sha256));
    if (taille === null)
      throw new ErreurMetier('ARCHIVE_NOT_UPLOADED', 422, 'APP-03 : archive absente de la quarantaine (à téléverser)');
    if (taille > (m.statique.limites ?? LIMITES_ARCHIVE_DEFAUT).tailleMax)
      throw new ErreurMetier('ARCHIVE_INVALID', 422, 'APP-03 : archive trop grande');
  }
  // PRF-04 : le plafond de débit demandé est jugé sur la capacité montante mesurée de la région (E-35).
  await exigerDebitAdmis(
    c,
    String(man.spec['region']),
    (man.spec['limits'] as { bandwidthMbps?: number } | undefined)?.bandwidthMbps,
  );
  const [etiquette, ...reste] = man.spec.domain.split('.');
  const extension = reste.join('.');
  if (etiquette !== man.metadata.name)
    throw new ErreurMetier('DOMAIN_NAME_MISMATCH', 422, 'le nom complet commence par le nom de l’application (§10.1)');
  const ext = await c.query<{ id: string }>("SELECT id FROM extensions WHERE nom = $1 AND etat = 'ACTIVE'", [
    extension,
  ]);
  const extensionId = ext.rows[0]?.id;
  if (extensionId === undefined) throw new ErreurMetier('EXTENSION_UNKNOWN', 422, `extension inconnue : ${extension}`);
  // Disponibilité du nom : conflit synchrone (409), avant toute mise en file ; la réservation tranche (DNS-06).
  const nom = await reserver(c, x, etiquette, extensionId);
  const id = identifiantTechnique(man.metadata.name);
  const ins = await c.query<{ id: string }>(
    `INSERT INTO applications (organisation_id, nom_id, identifiant_technique, nom, domaine, classe, manifeste)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [organisationId, nom.id, id, man.metadata.name, man.spec.domain, man.spec.class, JSON.stringify(man)],
  );
  const applicationId = ins.rows[0]?.id;
  if (applicationId === undefined) throw new Error('application non créée');
  await enregistrerEvenement(c, {
    agregatType: 'application',
    agregatId: applicationId,
    version: 1,
    type: 'application.brouillon',
    donnees: { nom: man.metadata.name, domaine: man.spec.domain },
    correlation: x.correlation,
    organisationId,
  });
  await changerEtatApplication(c, x, applicationId, 'provisionner');
  await c.query(
    `INSERT INTO deploiements (application_id, numero, source, image, empreinte_image)
       VALUES ($1, 1, $2, $3, $4)`,
    source.type === 'archive'
      ? [applicationId, JSON.stringify({ archive: { sha256: source.sha256 } }), ...refArchive(source.sha256)]
      : [applicationId, JSON.stringify({ image: source.reference }), source.reference, source.empreinte],
  );
  // La tâche porte le NOM comme ressource : la garde « aucune_tache_active » du registre protège la réservation.
  const tacheId = await creerTache(c, x, {
    organisationId,
    type: TACHE_CREATION,
    ressourceId: nom.id,
    parametres: parametresTache(x, { applicationId }),
  });
  return { applicationId, tacheId };
}

/** Colonnes `image` et `empreinte_image` d'une version issue d'une archive (contraintes de 0027 : empreinte SHA-256). */
const refArchive = (sha256: string): [string, string] => [`archive@sha256:${sha256}`, `sha256:${sha256}`];

export interface DemandeMiseAJour {
  /** Désigne la nouvelle image : `{ image: "<registre>/<dépôt>@sha256:…" }`. */
  readonly source: unknown;
  /** Migration de base : étape explicite, précédée d'une sauvegarde ; doit rester compatible avec la version antérieure. */
  readonly migration?: { readonly id: string; readonly compatiblePrecedente: boolean };
  /**
   * APP-06 : « restauration » autorise une migration NON compatible avec la version antérieure, parce que le retour arrière
   * remet alors la base à la sauvegarde faite juste avant (paire code + base). RISQUE (INV-04) : les écritures faites depuis
   * la sauvegarde sont perdues ; décision du MOA à signer. Sans cette option, l'expansion/contraction reste exigée.
   */
  readonly retourBase?: 'restauration';
}

export async function demanderMiseAJour(
  c: Client,
  x: Contexte,
  m: Pick<Moteur, 'registreInterne' | 'statique' | 'constructions'>,
  applicationId: string,
  d: DemandeMiseAJour,
): Promise<{ tacheId: string }> {
  const app = await lireAppVerrouillee(c, applicationId);
  await exigerOrganisationActive(c, app.organisation_id);
  await exigerQuotasOrganisation(c, app.organisation_id, 'deploiement');
  const source = analyserSource(await resoudreSourceGit(c, m, app.organisation_id, d.source), m.registreInterne);
  const statique = app.classe === 'statique';
  if (source.type !== (statique ? 'archive' : 'image'))
    throw new ErreurMetier(
      'SOURCE_INVALID',
      422,
      statique ? 'mise à jour : une archive est attendue' : 'mise à jour : une image est attendue',
    );
  // APP-03 : l'image d'une mise à jour est dans le dépôt de l'organisation, jamais celui d'un autre locataire.
  if (source.type === 'image')
    exigerImageDeLOrganisation(source, await identifiantOrganisation(c, app.organisation_id));
  if (source.type === 'archive') {
    if (m.statique === undefined)
      throw new ErreurMetier(
        'STATIC_SERVING_NOT_DELIVERED',
        501,
        'APP-03 : service statique non configuré (non vérifié)',
      );
    if ((await m.statique.quarantaine.taille(cleArchive(source.sha256))) === null)
      throw new ErreurMetier('ARCHIVE_NOT_UPLOADED', 422, 'APP-03 : archive absente de la quarantaine (à téléverser)');
    if (d.migration !== undefined)
      throw new ErreurMetier('MIGRATION_INCOMPATIBLE', 422, 'un site statique n’a pas de base à migrer');
  }
  if (
    d.migration !== undefined &&
    (!/^[A-Za-z0-9._-]{1,200}$/.test(d.migration.id) ||
      (!d.migration.compatiblePrecedente && d.retourBase !== 'restauration'))
  )
    throw new ErreurMetier(
      'MIGRATION_INCOMPATIBLE',
      422,
      'APP-06 : une migration doit rester compatible avec la version antérieure',
    );
  // La transition est faite ICI : deux mises à jour simultanées ne passent pas toutes les deux (409).
  await changerEtatApplication(c, x, applicationId, 'mettre_a_jour');
  // Une action en vol (arrêt, redémarrage…) n'a pas encore changé l'état : elle interdit aussi la mise à jour.
  await exigerAucuneOperationEnCours(c, app.id);
  const n = await c.query<{ n: number }>(
    'SELECT coalesce(max(numero), 0) + 1 AS n FROM deploiements WHERE application_id = $1',
    [app.id],
  );
  const numero = Number(n.rows[0]?.n);
  await c.query(
    `INSERT INTO deploiements (application_id, numero, source, image, empreinte_image) VALUES ($1, $2, $3, $4, $5)`,
    source.type === 'archive'
      ? [app.id, numero, JSON.stringify({ archive: { sha256: source.sha256 } }), ...refArchive(source.sha256)]
      : [app.id, numero, JSON.stringify({ image: source.reference }), source.reference, source.empreinte],
  );
  const tacheId = await creerTache(c, x, {
    organisationId: app.organisation_id,
    type: TACHE_MISE_A_JOUR,
    ressourceId: app.id,
    parametres: parametresTache(x, {
      applicationId,
      numero,
      ...(d.migration !== undefined ? { migration: d.migration } : {}),
    }),
  });
  return { tacheId };
}

export type ActionApplication = 'arreter' | 'demarrer' | 'redemarrer' | 'activer' | 'desactiver' | 'supprimer';

export async function demanderAction(
  c: Client,
  x: Contexte,
  applicationId: string,
  action: ActionApplication,
  nomSaisi?: string,
): Promise<{ tacheId: string }> {
  // Verrou de ligne : deux demandes simultanées sur la même application passent l'une après l'autre.
  const app = await lireAppVerrouillee(c, applicationId);
  // Refus synchrone d'une action que la machine n'admet pas, et de la suppression sans saisie du nom (APP-02).
  const r = appliquer(MACHINES.application, app.etat, action);
  if (!r.ok) throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, r.detail);
  // Une seule opération en vol : l'état n'est changé qu'à la fin de la tâche, donc une seconde demande validée sur
  // le même état serait jouée sur la grappe avant d'être refusée (constat : désactiver puis arrêter → 0 instance).
  await exigerAucuneOperationEnCours(c, app.id);
  // ADM-08 : un locataire suspendu ne relance rien ; seule la suppression, qui suit APP-02, reste permise.
  if (action !== 'supprimer') await exigerOrganisationActive(c, app.organisation_id);
  if (action === 'supprimer' && nomSaisi !== app.nom)
    throw new ErreurMetier(
      'NAME_CONFIRMATION_REQUIRED',
      422,
      'APP-02 : la suppression exige la saisie du nom de l’application',
    );
  const tacheId = await creerTache(c, x, {
    organisationId: app.organisation_id,
    type: TACHE_ACTION,
    ressourceId: app.id,
    parametres: parametresTache(x, { applicationId, action, ...(nomSaisi !== undefined ? { nomSaisi } : {}) }),
  });
  return { tacheId };
}

// ── Journal d'intention des ressources (APP-01) ───────────────────────────────────────────────────────────

/** Inscrit AVANT création, hors de la transaction de la tâche : l'inscription survit à l'annulation de celle-ci. */
async function inscrire(pool: pg.Pool, applicationId: string, type: string, reference: string): Promise<void> {
  await pool.query(
    `INSERT INTO ressources_application (application_id, type, reference) VALUES ($1, $2, $3)
     ON CONFLICT (application_id, type, reference) DO UPDATE SET retire_le = NULL`,
    [applicationId, type, reference],
  );
}

export interface RessourceInscrite {
  readonly type: string;
  readonly reference: string;
  readonly retire: boolean;
}
export async function ressourcesInscrites(pool: pg.Pool, applicationId: string): Promise<RessourceInscrite[]> {
  const r = await pool.query<{ type: string; reference: string; retire_le: Date | null }>(
    'SELECT type, reference, retire_le FROM ressources_application WHERE application_id = $1 ORDER BY cree_le, id',
    [applicationId],
  );
  return r.rows.map((l) => ({ type: l.type, reference: l.reference, retire: l.retire_le !== null }));
}

// ── Noms servis par une application (alimente `heberges` du service de résolution, DNS-15) ──────────────

export async function nomsHebergesParApplication(pool: pg.Pool): Promise<Set<string>> {
  const r = await pool.query<{ nom_complet: string }>('SELECT nom_complet FROM routes_application WHERE actif');
  return new Set(r.rows.map((l) => l.nom_complet));
}

// ── Routes de passerelle (PKI-07 : le registre `routes_passerelle` est la source de la configuration) ──────

/** Amont d'une route : adresse IP littérale et port du service de l'espace ; jamais un nom à résoudre. */
const amontDe = (ip: string, port: number): string => `${isIPv6(ip) ? `[${ip}]` : ip}:${String(port)}`;

/**
 * Pose, dans le registre de la passerelle, la route de chaque nom de l'application. Une route de même nom qui
 * n'appartient pas à cette application (posée à la main, ou par une autre) n'est jamais écrasée : conflit.
 */
async function poserRoutesPasserelle(c: Client, app: LigneApp, noms: readonly string[], amont: string): Promise<void> {
  const regionDeclaree = app.manifeste.spec['region'];
  const region = typeof regionDeclaree === 'string' ? regionDeclaree : 'mere';
  for (const n of noms) {
    const r = await c.query(
      `INSERT INTO routes_passerelle (nom, region, amont, actif, application_id) VALUES ($1, $2, $3, true, $4)
       ON CONFLICT (nom) DO UPDATE SET amont = $3, actif = true, version = routes_passerelle.version + 1
         WHERE routes_passerelle.application_id = $4`,
      [n, region, amont, app.id],
    );
    if (r.rowCount !== 1)
      throw new ErreurMetier(
        'GATEWAY_ROUTE_CONFLICT',
        409,
        `la passerelle a déjà une route pour ${n}, qui n'est pas à cette application`,
      );
  }
}

/** Active ou désactive les routes de passerelle de l'application (aucune ligne n'est supprimée : registre). */
async function basculerRoutesPasserelle(c: Client, applicationId: string, actif: boolean): Promise<void> {
  await c.query(
    'UPDATE routes_passerelle SET actif = $2, version = version + 1 WHERE application_id = $1 AND actif <> $2',
    [applicationId, actif],
  );
}

// ── Exécutants ────────────────────────────────────────────────────────────────────────────────────────────

const texte = (v: unknown): string => (typeof v === 'string' ? v : '');

async function preuveDeploiement(pool: pg.Pool, applicationId: string, numero: number, p: PreuveChaine): Promise<void> {
  await pool.query(
    'UPDATE deploiements SET sbom_sha256 = $3, analyse_vulnerabilites = $4, cle_signature = $5, maj_le = now() WHERE application_id = $1 AND numero = $2',
    [applicationId, numero, p.sbomSha256, JSON.stringify(p.analyse), p.signature.cle],
  );
}

/**
 * QUARANTAINE → CONTRÔLE → ANTIVIRUS (SEC-13, EXP-04). Rend les fichiers à publier, ou lève un refus : dans ce cas rien
 * n'a été écrit dans le compartiment servi. Une archive refusée sur le fond (virus, type, forme) est retirée de la
 * quarantaine ; un antivirus indisponible la laisse en place (refus REPRENABLE, 503).
 */
export async function controlerArchive(
  st: PorteStatique,
  sha256: string,
): Promise<{
  fichiers: FichierSite[];
  inventaire: ReturnType<typeof inventaireSite>;
}> {
  const cle = cleArchive(sha256);
  const zip = await st.quarantaine.lire(cle);
  if (zip === null) throw new ErreurMetier('ARCHIVE_NOT_UPLOADED', 422, 'APP-03 : archive absente de la quarantaine');
  try {
    const lu = lireArchiveZip(Buffer.from(zip), sha256, st.limites ?? LIMITES_ARCHIVE_DEFAUT);
    const c = controlerSite(lu.entrees);
    if ('refus' in c) throw refuserSite(c.refus);
    const a = await analyserSite(st.analyseur, zip, c.fichiers);
    if (a !== null) throw refuserSite(a);
    return { fichiers: c.fichiers, inventaire: inventaireSite(c.fichiers) };
  } catch (e) {
    if (!(e instanceof ErreurMetier && e.code === 'ANTIVIRUS_UNAVAILABLE')) await st.quarantaine.supprimer(cle);
    throw e;
  }
}

const preuveStatique = (inv: ReturnType<typeof inventaireSite>): Record<string, unknown> => ({
  antivirus: { moteur: 'clamav', portee: 'archive et fichiers', resultat: 'sain', fichiers: inv.fichiers },
  inventaire: inv,
});

/** Bascule les routes d'un site (registre des routes applicatives ET routes de passerelle, APP-02). */
async function basculerRoutes(c: Client, applicationId: string, actif: boolean): Promise<void> {
  await c.query('UPDATE routes_application SET actif = $2, maj_le = now() WHERE application_id = $1', [
    applicationId,
    actif,
  ]);
  await c.query(
    `UPDATE routes_passerelle SET actif = $2, version = version + 1
      WHERE statique AND nom IN (SELECT nom_complet FROM routes_application WHERE application_id = $1)`,
    [applicationId, actif],
  );
}

/** Le manifeste active-t-il le hors connexion (niveau L, A ou N) ? */
export const horsConnexionActif = (m: Manifeste): boolean => {
  const l = (m.spec as { offline?: { level?: string } }).offline?.level;
  return l === 'L' || l === 'A' || l === 'N';
};

export function executantsApplications(m: Moteur): Readonly<Record<string, Executant>> {
  const delai = m.delaiPretMs ?? DELAI_PRET_DEFAUT_MS;
  const opt = m.options ?? {};
  const pret = async (id: string, image: string): Promise<boolean> =>
    (await attendrePret(m.grappe, id, image, delai)) === 'pret';

  const statique = (): PorteStatique => {
    if (m.statique === undefined)
      throw new ErreurMetier(
        'STATIC_SERVING_NOT_DELIVERED',
        501,
        'APP-03 : service statique non configuré (non vérifié)',
      );
    return m.statique;
  };

  /** Création d'un site statique : contrôle et antivirus AVANT toute ressource, puis compartiment, fichiers, routes. */
  const creerStatique = async (c: Client, x: Contexte, app: LigneApp, sha256: string): Promise<void> => {
    const st = statique();
    const id = app.identifiant_technique;
    const { fichiers, inventaire } = await controlerArchive(st, sha256);
    const region = texte(app.manifeste.spec['region']);
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(region))
      throw new ErreurMetier('REGION_INVALID', 422, 'région du site invalide pour une route de passerelle');
    const ns = espaceDe(id);
    await inscrire(m.pool, app.id, 'espace', ns);
    await m.grappe.appliquer(objetsEspace(m.modeleEspace, id));
    // Chaque ressource est inscrite AVANT d'être créée (APP-01).
    await inscrire(m.pool, app.id, 'compartiment', id);
    await publierSite(
      st.sites,
      id,
      preparerFichiersSite(fichiers, horsConnexionActif(app.manifeste)),
      (st.limites ?? LIMITES_ARCHIVE_DEFAUT).totalMax,
    );
    const { amont, hote } = await st.sites.amont(id);
    const port = Number(amont.slice(amont.lastIndexOf(':') + 1));
    const noms = [
      app.domaine,
      ...((app.manifeste.spec['subdomains'] as string[] | undefined) ?? []).map((n) => `${n}.${app.domaine}`),
    ];
    for (const n of noms) {
      await c.query(
        `INSERT INTO routes_application (application_id, nom_complet, espace, service, port, actif)
           VALUES ($1, $2, $3, 'garage-web', $4, true)
         ON CONFLICT (nom_complet) DO UPDATE SET espace = $3, service = 'garage-web', port = $4, actif = true, maj_le = now()
           WHERE routes_application.application_id = $1`,
        [app.id, n, ns, port],
      );
      // La passerelle lit CE registre (passerelles.ts) : sa configuration est générée, jamais écrite à la main.
      const r = await c.query(
        `INSERT INTO routes_passerelle (nom, region, amont, hote_amont, statique, websocket, actif, application_id)
           VALUES ($1, $2, $3, $4, true, false, true, $5)
         ON CONFLICT (nom) DO UPDATE SET amont = $3, hote_amont = $4, statique = true, actif = true, version = routes_passerelle.version + 1
           WHERE routes_passerelle.application_id = $5`,
        [n, region, amont, hote, app.id],
      );
      if (r.rowCount !== 1)
        throw new ErreurMetier(
          'GATEWAY_ROUTE_CONFLICT',
          409,
          `la passerelle a déjà une route pour ${n}, qui n'est pas à cette application`,
        );
    }
    await c.query(
      'UPDATE deploiements SET sbom_sha256 = $3, analyse_vulnerabilites = $4, maj_le = now() WHERE application_id = $1 AND numero = $2',
      [app.id, 1, inventaire.sha256, JSON.stringify(preuveStatique(inventaire))],
    );
    await c.query("UPDATE deploiements SET etat = 'ACTIF', maj_le = now() WHERE application_id = $1 AND numero = 1", [
      app.id,
    ]);
    await attribuer(c, x, app.nom_id, app.organisation_id);
    await changerEtatApplication(c, x, app.id, 'terminer');
    await st.quarantaine.supprimer(cleArchive(sha256));
  };

  /** Mise à jour d'un site statique : la nouvelle archive est contrôlée et analysée AVANT toute écriture. */
  const mettreAJourStatique = async (
    c: Client,
    x: Contexte,
    app: LigneApp,
    numero: number,
    sha256: string,
  ): Promise<void> => {
    const st = statique();
    const { fichiers, inventaire } = await controlerArchive(st, sha256);
    await publierSite(
      st.sites,
      app.identifiant_technique,
      preparerFichiersSite(fichiers, horsConnexionActif(app.manifeste)),
      (st.limites ?? LIMITES_ARCHIVE_DEFAUT).totalMax,
    );
    await c.query(
      'UPDATE deploiements SET sbom_sha256 = $3, analyse_vulnerabilites = $4, maj_le = now() WHERE application_id = $1 AND numero = $2',
      [app.id, numero, inventaire.sha256, JSON.stringify(preuveStatique(inventaire))],
    );
    const nouveau = { ...app.manifeste, spec: { ...app.manifeste.spec, source: { archive: { sha256 } } } } as Manifeste;
    await c.query(
      "UPDATE deploiements SET etat = 'REMPLACE', maj_le = now() WHERE application_id = $1 AND etat = 'ACTIF'",
      [app.id],
    );
    await c.query("UPDATE deploiements SET etat = 'ACTIF', maj_le = now() WHERE application_id = $1 AND numero = $2", [
      app.id,
      numero,
    ]);
    await changerEtatApplication(c, x, app.id, 'terminer', nouveau);
    await st.quarantaine.supprimer(cleArchive(sha256));
  };

  const creer: Executant = {
    async executer(c, x, _t, p) {
      const app = await lireApp(m.pool, texte(p['applicationId']));
      const id = app.identifiant_technique;
      const src = analyserSource(app.manifeste.spec['source'], m.registreInterne);
      if (src.type === 'archive') return creerStatique(c, x, app, src.sha256);
      exigerImageDeLOrganisation(src, await identifiantOrganisation(m.pool, app.organisation_id));
      // APP-05 : signature, SBOM, analyse — avant toute ressource ; une image refusée ne laisse rien derrière elle.
      const preuve = await verifierChaine(m.chaine, src.depot, src.empreinte);
      await preuveDeploiement(m.pool, app.id, 1, preuve);
      const ns = espaceDe(id);
      // Chaque ressource est inscrite AVANT d'être créée.
      await inscrire(m.pool, app.id, 'espace', ns);
      await m.grappe.appliquer(objetsEspace(m.modeleEspace, id));
      await inscrire(m.pool, app.id, 'deploiement', `${ns}/${NOM_CHARGE}`);
      await inscrire(m.pool, app.id, 'service', `${ns}/${NOM_CHARGE}`);
      await m.grappe.appliquer(objetsCharge(id, app.manifeste, src.reference, opt));
      if (!(await pret(id, src.reference)))
        throw new ErreurMetier(
          'DEPLOYMENT_NOT_READY',
          504,
          'APP-01 : la sonde de disponibilité n’a pas réussi dans le délai',
        );
      // Routes : nom complet et sous-domaines vers le service de l'espace. Aucune configuration de passerelle ici.
      const port = app.manifeste.spec.port ?? 0;
      const noms = [
        app.domaine,
        ...((app.manifeste.spec['subdomains'] as string[] | undefined) ?? []).map((s) => `${s}.${app.domaine}`),
      ];
      for (const n of noms)
        await c.query(
          `INSERT INTO routes_application (application_id, nom_complet, espace, service, port, actif)
             VALUES ($1, $2, $3, $4, $5, true)
           ON CONFLICT (nom_complet) DO UPDATE SET espace = $3, service = $4, port = $5, actif = true, maj_le = now()
             WHERE routes_application.application_id = $1`,
          [app.id, n, ns, NOM_CHARGE, port],
        );
      // Passerelle : le registre de ses routes reçoit les mêmes noms, vers l'adresse du service de l'espace.
      const ip = await m.grappe.adresseService(ns, NOM_CHARGE);
      if (ip === undefined) throw new ErreurMetier('SERVICE_ADDRESS_UNKNOWN', 503, 'adresse du service inconnue');
      await poserRoutesPasserelle(c, app, noms, amontDe(ip, port));
      await c.query("UPDATE deploiements SET etat = 'ACTIF', maj_le = now() WHERE application_id = $1 AND numero = 1", [
        app.id,
      ]);
      await attribuer(c, x, app.nom_id, app.organisation_id);
      await changerEtatApplication(c, x, app.id, 'terminer');
    },
    async compenser(c, x, _t, p) {
      const app = await lireApp(m.pool, texte(p['applicationId']));
      const r = await m.pool.query<{ type: string; reference: string }>(
        'SELECT type, reference FROM ressources_application WHERE application_id = $1 AND retire_le IS NULL ORDER BY cree_le DESC, id DESC',
        [app.id],
      );
      for (const l of r.rows) {
        if (l.type === 'espace') await m.grappe.supprimerEspace(l.reference);
        else if (l.type === 'compartiment') await statique().sites.detruire(l.reference);
        else {
          const [espace = '', nom = ''] = l.reference.split('/');
          await m.grappe.supprimer(l.type === 'service' ? 'Service' : 'Deployment', espace, nom);
        }
        await m.pool.query(
          'UPDATE ressources_application SET retire_le = now() WHERE application_id = $1 AND type = $2 AND reference = $3',
          [app.id, l.type, l.reference],
        );
      }
      await basculerRoutesPasserelle(c, app.id, false);
      await c.query(
        `UPDATE routes_passerelle SET actif = false, version = version + 1
          WHERE statique AND nom IN (SELECT nom_complet FROM routes_application WHERE application_id = $1)`,
        [app.id],
      );
      await c.query('DELETE FROM routes_application WHERE application_id = $1', [app.id]);
      await c.query(
        "UPDATE deploiements SET etat = 'ECHEC', maj_le = now() WHERE application_id = $1 AND etat = 'PREPARE'",
        [app.id],
      );
      const nom = await c.query<{ etat: string }>('SELECT etat FROM noms WHERE id = $1', [app.nom_id]);
      if (nom.rows[0]?.etat === 'RESERVE') await changerNom(c, x, app.nom_id, 'liberer');
      if (app.etat === 'PROVISIONNEMENT') await changerEtatApplication(c, x, app.id, 'echouer');
    },
  };

  const miseAJour: Executant = {
    async executer(c, x, _t, p) {
      const app = await lireApp(m.pool, texte(p['applicationId']));
      const numero = Number(p['numero']);
      const d = (
        await m.pool.query<{
          image: string;
          empreinte_image: string;
          sauvegarde_id: string | null;
          migration_jouee: string | null;
        }>(
          'SELECT image, empreinte_image, sauvegarde_id, migration_jouee FROM deploiements WHERE application_id = $1 AND numero = $2',
          [app.id, numero],
        )
      ).rows[0];
      if (d === undefined) throw new ErreurMetier('DEPLOYMENT_NOT_FOUND', 404, 'version introuvable');
      if (app.classe === 'statique')
        return mettreAJourStatique(c, x, app, numero, d.empreinte_image.slice('sha256:'.length));
      const src = await sourceImage(m.pool, m.registreInterne, app.organisation_id, { image: d.image });
      const preuve = await verifierChaine(m.chaine, src.depot, src.empreinte);
      await preuveDeploiement(m.pool, app.id, numero, preuve);
      const migration = p['migration'] as { id: string; compatiblePrecedente: boolean } | undefined;
      if (migration !== undefined) {
        if (m.donnees === undefined)
          throw new ErreurMetier(
            'DATA_SERVICE_ABSENT',
            422,
            'APP-06 : sans service de sauvegarde, aucune migration n’est jouée',
          );
        // APP-06 : la sauvegarde PRÉCÈDE la migration ; si elle échoue, la migration n'est jamais jouée.
        if (d.sauvegarde_id === null) {
          const s = await m.donnees.sauvegarder(app.identifiant_technique);
          await m.pool.query(
            'UPDATE deploiements SET sauvegarde_id = $3, maj_le = now() WHERE application_id = $1 AND numero = $2',
            [app.id, numero, s.id],
          );
        }
        if (d.migration_jouee === null) {
          await m.donnees.migrer(app.identifiant_technique, migration.id);
          await m.pool.query(
            'UPDATE deploiements SET migration_jouee = $3, maj_le = now() WHERE application_id = $1 AND numero = $2',
            [app.id, numero, migration.id],
          );
        }
      }
      await m.grappe.appliquer(objetsCharge(app.identifiant_technique, app.manifeste, src.reference, opt));
      // Non-reprise (422) : une version qui n'est pas prête ne le deviendra pas en la rejouant ; le retour arrière suit.
      if (!(await pret(app.identifiant_technique, src.reference)))
        throw new ErreurMetier(
          'UPDATE_NOT_READY',
          422,
          'APP-06 : la nouvelle version échoue à la sonde de disponibilité',
        );
      const nouveau = {
        ...app.manifeste,
        spec: { ...app.manifeste.spec, source: { image: src.reference } },
      } as Manifeste;
      await c.query(
        "UPDATE deploiements SET etat = 'REMPLACE', maj_le = now() WHERE application_id = $1 AND etat = 'ACTIF'",
        [app.id],
      );
      await c.query(
        "UPDATE deploiements SET etat = 'ACTIF', maj_le = now() WHERE application_id = $1 AND numero = $2",
        [app.id, numero],
      );
      await changerEtatApplication(c, x, app.id, 'terminer', nouveau);
      // APP-06 : la paire (code, base) est enregistrée avec le déploiement (décision de l'utilisateur du 2026-12-29).
      const prec = await paireActive(m.pool, { applicationId: app.id });
      const paire = await ouvrirPaire(
        m.pool,
        { organisationId: app.organisation_id, applicationId: app.id },
        { code: d.empreinte_image, schema: migration?.id ?? prec?.schema ?? 'aucune' },
        { deploiementNumero: numero },
      );
      await activerPaire(m.pool, { applicationId: app.id }, paire.id);
    },
    async compenser(c, x, _t, p) {
      const app = await lireApp(m.pool, texte(p['applicationId']));
      const numero = Number(p['numero']);
      // APP-06 : retour arrière automatique, vers la version qui était en service.
      if (app.etat === 'MISE_A_JOUR') await transaction(m.pool, (t) => changerEtatApplication(t, x, app.id, 'echouer'));
      if (app.classe === 'statique') {
        // Le contrôle et l'antivirus précèdent toute écriture : un refus laisse le site en service tel qu'il était.
        // NON VÉRIFIÉ : un échec en cours de publication (réseau, Garage) ne rétablit pas la version précédente.
        await c.query(
          "UPDATE deploiements SET etat = 'ECHEC', maj_le = now() WHERE application_id = $1 AND numero = $2",
          [app.id, numero],
        );
        await changerEtatApplication(c, x, app.id, 'terminer');
        return;
      }
      try {
        const prec = (
          await m.pool.query<{ image: string }>(
            "SELECT image FROM deploiements WHERE application_id = $1 AND etat = 'ACTIF'",
            [app.id],
          )
        ).rows[0];
        if (prec === undefined)
          throw new ErreurMetier('NO_PREVIOUS_VERSION', 500, 'aucune version précédente en service');
        await m.grappe.appliquer(objetsCharge(app.identifiant_technique, app.manifeste, prec.image, opt));
        if (!(await pret(app.identifiant_technique, prec.image)))
          throw new ErreurMetier('ROLLBACK_NOT_READY', 500, 'la version précédente n’est pas redevenue disponible');
        // APP-06 : le retour arrière est celui de la PAIRE : si la migration jouée n'est pas compatible avec la version
        // précédente du code, la base revient à la sauvegarde faite avant elle (sinon le code précédent lirait un schéma
        // qu'il ne connaît pas). Une migration compatible ne se défait pas : restaurer perdrait des écritures (INV-04).
        const mig = p['migration'] as { id: string; compatiblePrecedente: boolean } | undefined;
        const jouee = (
          await m.pool.query<{ sauvegarde_id: string | null; migration_jouee: string | null }>(
            'SELECT sauvegarde_id, migration_jouee FROM deploiements WHERE application_id = $1 AND numero = $2',
            [app.id, numero],
          )
        ).rows[0];
        if (mig?.compatiblePrecedente === false && jouee !== undefined && jouee.migration_jouee !== null) {
          if (jouee.sauvegarde_id === null || m.donnees?.restaurer === undefined)
            throw new ErreurMetier(
              'ROLLBACK_BASE_UNAVAILABLE',
              500,
              'APP-06 : le code précédent est remis, mais la base ne peut pas revenir à la sauvegarde (service absent) : intervention de l’opérateur',
            );
          await m.donnees.restaurer(app.identifiant_technique, jouee.sauvegarde_id);
        }
      } catch (e) {
        await transaction(m.pool, (t) => changerEtatApplication(t, x, app.id, 'echouer'));
        throw e;
      }
      await c.query(
        "UPDATE deploiements SET etat = 'ECHEC', maj_le = now() WHERE application_id = $1 AND numero = $2",
        [app.id, numero],
      );
      await changerEtatApplication(c, x, app.id, 'terminer');
    },
  };

  /**
   * APP-02 : remet la grappe dans l'état que la base établit (la seule vérité, INV-05) : instances (0 si arrêtée),
   * route (inactive si désactivée). Idempotent ; sert de compensation quand une action échoue après avoir agi.
   */
  const retablirEtatReel = async (c: Client, applicationId: string): Promise<void> => {
    const app = await lireApp(m.pool, applicationId);
    if (!['EN_SERVICE', 'DEGRADEE', 'ARRETEE', 'DESACTIVEE'].includes(app.etat)) return;
    // Un site statique n'a pas de pod : seules ses routes suivent l'état de la base.
    if (app.classe === 'statique') {
      await basculerRoutes(c, app.id, app.etat !== 'DESACTIVEE' && app.etat !== 'ARRETEE');
      return;
    }
    const id = app.identifiant_technique;
    if (!(await m.grappe.espaceExiste(espaceDe(id)))) return;
    const image = await sourceImage(m.pool, m.registreInterne, app.organisation_id, app.manifeste.spec['source']);
    // La marque du dernier redémarrage fait partie de l'état réel : la retirer changerait le gabarit de pod et
    // relancerait toutes les instances alors que l'action compensée n'a rien changé.
    const redemarrage = (await m.grappe.etatDeploiement(espaceDe(id), NOM_CHARGE))?.redemarrage;
    const base = redemarrage !== undefined ? { ...opt, redemarrage } : opt;
    await m.grappe.appliquer(
      objetsCharge(id, app.manifeste, image.reference, app.etat === 'ARRETEE' ? { ...base, instances: 0 } : base),
    );
    await c.query('UPDATE routes_application SET actif = $2, maj_le = now() WHERE application_id = $1', [
      app.id,
      app.etat !== 'DESACTIVEE',
    ]);
    await basculerRoutesPasserelle(c, app.id, app.etat !== 'DESACTIVEE');
  };

  const agir: Executant = {
    async executer(c, x, _t, p) {
      const app = await lireApp(m.pool, texte(p['applicationId']));
      const action = texte(p['action']) as ActionApplication;
      // APP-02 : la transition est vérifiée AVANT d'agir sur la grappe. Une action devenue impossible (l'état a
      // changé depuis la demande) est refusée sans avoir touché à rien ; elle n'est jamais jouée puis annulée.
      const verdict = appliquer(MACHINES.application, app.etat, action);
      if (!verdict.ok) throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, verdict.detail);
      const id = app.identifiant_technique;
      const source = analyserSource(app.manifeste.spec['source'], m.registreInterne);
      // Un site statique n'a pas de pod (ADR-20) : arrêter, démarrer ou supprimer agit sur ses ROUTES.
      const estStatique = source.type === 'archive';
      if (source.type === 'image')
        exigerImageDeLOrganisation(source, await identifiantOrganisation(m.pool, app.organisation_id));
      const ref = source.type === 'image' ? source.reference : '';
      const route = async (actif: boolean): Promise<void> => {
        if (estStatique) {
          await basculerRoutes(c, app.id, actif);
          return;
        }
        await c.query('UPDATE routes_application SET actif = $2, maj_le = now() WHERE application_id = $1', [
          app.id,
          actif,
        ]);
        await basculerRoutesPasserelle(c, app.id, actif);
      };
      const charge = async (o: OptionsCharge, echec?: string): Promise<void> => {
        if (estStatique) return;
        await m.grappe.appliquer(objetsCharge(id, app.manifeste, ref, o));
        if (echec !== undefined && !(await pret(id, ref))) throw new ErreurMetier('DEPLOYMENT_NOT_READY', 504, echec);
      };
      if (action === 'arreter') {
        await charge({ ...opt, instances: 0 });
        if (estStatique) await route(false);
      } else if (action === 'demarrer') {
        await charge(opt, 'démarrage : sonde non réussie');
        if (estStatique) await route(true);
      } else if (action === 'redemarrer') {
        await charge(
          { ...opt, redemarrage: String((m.maintenant?.() ?? new Date()).getTime()) },
          'redémarrage : sonde non réussie',
        );
      } else if (action === 'desactiver') await route(false);
      else if (action === 'activer') await route(true);
      else {
        // APP-02 : saisie du nom (déjà exigée à la demande, revérifiée), sauvegarde finale AVANT toute suppression.
        if (p['nomSaisi'] !== app.nom) throw new ErreurMetier('NAME_CONFIRMATION_REQUIRED', 422, 'nom non saisi');
        if (m.donnees === undefined)
          throw new ErreurMetier('DATA_SERVICE_ABSENT', 422, 'APP-02 : sans sauvegarde finale, rien n’est supprimé');
        await m.donnees.sauvegardeFinale(id);
        await charge({ ...opt, instances: 0 });
        await route(false);
        await changerEtatApplication(c, x, app.id, 'supprimer');
        await changerEtatApplication(c, x, app.id, 'terminer');
        await changerNom(c, x, app.nom_id, 'supprimer');
        return;
      }
      await changerEtatApplication(c, x, app.id, action === 'redemarrer' ? 'redemarrer' : action);
    },
    // Compensation : la transaction de la tâche est annulée, la base garde l'état d'avant ; la grappe, qui a pu
    // être modifiée avant l'échec (instances à 0, redémarrage à moitié), est remise dans cet état réel.
    async compenser(c, _x, _t, p) {
      await retablirEtatReel(c, texte(p['applicationId']));
    },
  };

  return { [TACHE_CREATION]: creer, [TACHE_MISE_A_JOUR]: miseAJour, [TACHE_ACTION]: agir };
}

/**
 * APP-02 : fin de la rétention de 30 jours — l'espace (données comprises) est détruit, puis l'application passe à
 * SUPPRIMEE. Refusée avant l'échéance (garde « retention_echue » de la machine).
 */
export async function purgerApplication(m: Moteur, x: Contexte, applicationId: string): Promise<void> {
  const app = await lireApp(m.pool, applicationId);
  const maintenant = m.maintenant?.() ?? new Date();
  if (app.etat !== 'RETENTION') throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, 'application hors rétention');
  if (maintenant.getTime() < app.maj_le.getTime() + RETENTION_JOURS * 86_400_000)
    throw new ErreurMetier('GUARD_REFUSED', 409, 'transition refusée par la garde « retention_echue »');
  await m.grappe.supprimerEspace(espaceDe(app.identifiant_technique));
  // Un site statique : son compartiment (données comprises) est détruit avec l'espace, à l'échéance de la rétention.
  if (app.classe === 'statique' && m.statique !== undefined) await m.statique.sites.detruire(app.identifiant_technique);
  await m.pool.query(
    'UPDATE ressources_application SET retire_le = now() WHERE application_id = $1 AND retire_le IS NULL',
    [app.id],
  );
  await transaction(m.pool, (c) => changerEtatApplication(c, x, app.id, 'purger'));
}

export { compteDe };
