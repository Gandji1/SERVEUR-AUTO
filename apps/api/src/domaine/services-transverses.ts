import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { demanderAction } from './applications.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

/**
 * T5-01, SVC-12, SVC-13 — socle des services transverses (chapitre 18 du TDR).
 *
 * Un service est une APPLICATION de l'écosystème (SVC-12) : classe Argent au minimum, sauvegarde quotidienne au moins,
 * quotas et isolement de toute application (espace réseau fermé, APP-12). Ce module n'y ajoute que son rôle et son état
 * par région :
 *  - INACTIF jusqu'à ce que les tests du service aient réussi DANS la région (SVC-13) ; la base le refuse aussi ;
 *  - désactivable à tout moment, sans autre effet que l'arrêt de sa propre application : les sites des locataires, les
 *    autres services et l'administration ne sont ni lus ni modifiés par la désactivation.
 *
 * Aucune implémentation d'un service n'est livrée ici : chacun vient avec son ticket (T5-02 à T5-05, T5-07).
 */

export interface DefinitionService {
  readonly code: string;
  readonly titre: string;
  /** Exigences que ses tests d'acceptation couvrent ; avec TST-46 (porte du lot), elles sont exigées à l'activation. */
  readonly exigences: readonly string[];
  readonly ticket: string;
}

/** Les services du chapitre 18 (§18.1 à §18.3) et le Bridge d'interopérabilité (E-36, D33). */
export const CATALOGUE_SERVICES: readonly DefinitionService[] = [
  { code: 'annuaire', titre: 'Annuaire et recherche interne', exigences: ['SVC-01'], ticket: 'T5-02' },
  { code: 'identite', titre: 'Identité des visiteurs', exigences: ['SVC-02', 'SVC-03'], ticket: 'T5-02' },
  { code: 'etat-services', titre: 'Portail d’état et support', exigences: ['SVC-04'], ticket: 'T5-05' },
  { code: 'notifications', titre: 'Notifications', exigences: ['SVC-05', 'SVC-09'], ticket: 'T5-04' },
  { code: 'messagerie', titre: 'Messagerie instantanée interne', exigences: ['SVC-06'], ticket: 'T5-03' },
  { code: 'courriel', titre: 'Courriel interne', exigences: ['SVC-07'], ticket: 'T5-03' },
  { code: 'appels', titre: 'Appels audio et vidéo', exigences: ['SVC-08'], ticket: 'T5-04' },
  { code: 'sms', titre: 'Passerelle SMS', exigences: ['SVC-10'], ticket: 'T5-04' },
  { code: 'proxy-sortie', titre: 'Proxy de sortie', exigences: ['SVC-11'], ticket: 'T5-01' },
  { code: 'bridge', titre: 'Bridge d’interopérabilité externe', exigences: ['SVC-11', 'SVC-12'], ticket: 'D33' },
];

export const PORTE_DE_LOT = 'TST-46';
export const CLASSES_SERVICE: readonly string[] = ['argent', 'or'];
export const CADENCES_SAUVEGARDE: readonly string[] = ['daily', 'hourly'];
const ETATS_FERMES = ['SUPPRESSION', 'RETENTION', 'SUPPRIMEE'];

export const definitionDe = (code: string): DefinitionService | undefined =>
  CATALOGUE_SERVICES.find((d) => d.code === code);
export const essaisRequis = (d: DefinitionService): string[] => [...new Set([PORTE_DE_LOT, ...d.exigences])].sort();

/**
 * Modalités du Bridge que SEUL le MOA fournit (D33, E-36 « Questions ouvertes ») : le domaine réel du relais de courriel
 * et sa machine, le relais média, et les ADR des trois composants (courriel, chat invité, relais média). Aucune
 * valeur par défaut, aucune lecture d'environnement : tant qu'un chargeur signé du MOA n'existe pas, elles sont absentes.
 */
export interface ModalitesBridge {
  readonly domaineRelais: string;
  readonly machineRelais: string;
  readonly relaisMedia: string;
  readonly adrComposants: readonly string[];
}

/** Champs de modalités manquants ou incomplets ; vide seulement si le MOA a tout fourni. */
export function modalitesBridgeManquantes(m: Partial<ModalitesBridge> | undefined): string[] {
  const manque: string[] = [];
  if (m === undefined) return ['domaineRelais', 'machineRelais', 'relaisMedia', 'adrComposants'];
  for (const k of ['domaineRelais', 'machineRelais', 'relaisMedia'] as const)
    if (typeof m[k] !== 'string' || m[k].trim() === '') manque.push(k);
  const adr = m.adrComposants;
  if (
    !Array.isArray(adr) ||
    adr.length !== 3 ||
    adr.some((a: unknown) => typeof a !== 'string' || !/^ADR-\d{2,3}$/.test(a))
  )
    manque.push('adrComposants');
  return manque;
}

export interface ContexteServices {
  /** Région servie par cette instance ; une région n'active que ses propres services (INV-08). */
  readonly region: string;
  readonly modalitesBridge?: ModalitesBridge;
  readonly cycle?: PorteCycleService;
}

/** Cycle de vie de l'application qui porte le service : la seule chose que l'activation ou l'arrêt touche. */
export interface PorteCycleService {
  activer(c: Client, x: Contexte, applicationId: string, etat: string): Promise<void>;
  desactiver(c: Client, x: Contexte, applicationId: string, etat: string): Promise<void>;
}

/** Par le moteur d'applications (tâche asynchrone, machine « application ») : jamais d'écriture directe de l'état. */
export const cycleParDefaut: PorteCycleService = {
  async activer(c, x, applicationId, etat) {
    if (etat === 'DESACTIVEE') await demanderAction(c, x, applicationId, 'activer');
    else if (etat === 'ARRETEE') await demanderAction(c, x, applicationId, 'demarrer');
  },
  async desactiver(c, x, applicationId, etat) {
    if (etat === 'EN_SERVICE' || etat === 'DEGRADEE') await demanderAction(c, x, applicationId, 'desactiver');
  },
};

export interface ServiceTransverse {
  readonly code: string;
  readonly region: string;
  readonly applicationId: string;
  readonly etat: 'INACTIF' | 'ACTIF';
  readonly resultatTests: 'REUSSI' | 'ECHEC' | null;
  readonly testsLe: Date | null;
  readonly testsReference: string | null;
  readonly testsEmpreinte: string | null;
  readonly testsCouverts: readonly string[];
  readonly activeLe: Date | null;
  readonly desactiveLe: Date | null;
}

interface LigneService {
  code: string;
  region: string;
  application_id: string;
  etat: 'INACTIF' | 'ACTIF';
  resultat_tests: 'REUSSI' | 'ECHEC' | null;
  tests_le: Date | null;
  tests_reference: string | null;
  tests_empreinte: string | null;
  tests_couverts: string[];
  active_le: Date | null;
  desactive_le: Date | null;
}

const enService = (l: LigneService): ServiceTransverse => ({
  code: l.code,
  region: l.region,
  applicationId: l.application_id,
  etat: l.etat,
  resultatTests: l.resultat_tests,
  testsLe: l.tests_le,
  testsReference: l.tests_reference,
  testsEmpreinte: l.tests_empreinte,
  testsCouverts: l.tests_couverts,
  activeLe: l.active_le,
  desactiveLe: l.desactive_le,
});

const COLONNES = `code, region, application_id, etat, resultat_tests, tests_le, tests_reference, tests_empreinte,
  tests_couverts, active_le, desactive_le`;

function exigerRegionLocale(ctx: ContexteServices, region: string): void {
  if (region !== ctx.region)
    throw new ErreurMetier(
      'SERVICE_REGION_FOREIGN',
      422,
      'INV-08 : une région n’active et ne teste que ses propres services',
    );
}

function exigerDefinition(code: string): DefinitionService {
  const d = definitionDe(code);
  if (d === undefined) throw new ErreurMetier('SERVICE_UNKNOWN', 404, 'service transverse inconnu');
  return d;
}

/** Sous verrou : le service de la région, ou 404. */
async function lireVerrouille(c: Client, code: string, region: string): Promise<LigneService> {
  const r = await c.query<LigneService>(
    `SELECT ${COLONNES} FROM services_transverses WHERE code = $1 AND region = $2 FOR UPDATE`,
    [code, region],
  );
  const l = r.rows[0];
  if (l === undefined)
    throw new ErreurMetier('SERVICE_NOT_REGISTERED', 404, 'service non enregistré dans cette région');
  return l;
}

/**
 * Désigne l'application qui porte le service dans la région. SVC-12 : classe Argent au minimum et sauvegarde au moins
 * quotidienne déclarée au manifeste (la sauvegarde elle-même est celle de toute application active, BAK-01). Le service
 * naît INACTIF : rien n'est servi tant que SVC-13 n'est pas satisfait. Idempotent pour le même couple.
 */
export async function enregistrerService(
  c: Client,
  x: Contexte,
  ctx: ContexteServices,
  p: { readonly code: string; readonly region: string; readonly applicationId: string },
): Promise<ServiceTransverse> {
  exigerDefinition(p.code);
  exigerRegionLocale(ctx, p.region);
  const a = await c.query<{ etat: string; classe: string; sauvegarde: unknown; limites: unknown }>(
    `SELECT etat, classe, manifeste #>> '{spec,backup,schedule}' AS sauvegarde,
            manifeste #> '{spec,resources,limits}' AS limites
       FROM applications WHERE id = $1 FOR SHARE`,
    [p.applicationId],
  );
  const app = a.rows[0];
  if (app === undefined || ETATS_FERMES.includes(app.etat))
    throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
  if (!CLASSES_SERVICE.includes(app.classe))
    throw new ErreurMetier('SERVICE_CLASS_TOO_LOW', 422, 'SVC-12 : classe de service Argent au minimum');
  if (typeof app.sauvegarde !== 'string' || !CADENCES_SAUVEGARDE.includes(app.sauvegarde))
    throw new ErreurMetier(
      'SERVICE_BACKUP_MISSING',
      422,
      'SVC-12, BAK-01 : sauvegarde quotidienne déclarée au manifeste',
    );
  if (app.limites === null || app.limites === undefined)
    throw new ErreurMetier(
      'SERVICE_QUOTAS_MISSING',
      422,
      'SVC-12 : limites de ressources déclarées (quotas, isolement)',
    );
  const deja = await c.query<LigneService>(
    `SELECT ${COLONNES} FROM services_transverses WHERE (code = $1 AND region = $2) OR application_id = $3 FOR UPDATE`,
    [p.code, p.region, p.applicationId],
  );
  if (deja.rows.length > 0) {
    const l = deja.rows[0];
    if (
      deja.rows.length === 1 &&
      l !== undefined &&
      l.code === p.code &&
      l.region === p.region &&
      l.application_id === p.applicationId
    )
      return enService(l);
    throw new ErreurMetier('SERVICE_ALREADY_REGISTERED', 409, 'service ou application déjà enregistré');
  }
  const r = await c.query<LigneService>(
    `INSERT INTO services_transverses (code, region, application_id, cree_par) VALUES ($1, $2, $3, $4)
     RETURNING ${COLONNES}`,
    [p.code, p.region, p.applicationId, x.auteur],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'service.enregistre',
    ressource: `service/${p.code}/${p.region}`,
    apres: { applicationId: p.applicationId },
  });
  const l = r.rows[0];
  if (l === undefined) throw new Error('service non créé');
  return enService(l);
}

export interface RapportEssais {
  readonly resultat: 'REUSSI' | 'ECHEC';
  /** Identifiants des essais exécutés (TST-46, SVC-xx…) dont le rapport rend compte. */
  readonly couverts: readonly string[];
  readonly reference: string;
  /** SHA-256 du rapport d'essais conservé (TDR §26.1 : « reproductibles, datés, preuves conservées »). */
  readonly empreinte: string;
}

/**
 * Enregistre le résultat des essais du service dans la région. La plateforme ne les exécute pas : elle garde la
 * référence et l'empreinte du rapport. Un rapport « réussi » qui ne couvre pas TOUS les essais requis est refusé.
 */
export async function enregistrerEssais(
  c: Client,
  x: Contexte,
  ctx: ContexteServices,
  p: { readonly code: string; readonly region: string; readonly rapport: RapportEssais },
): Promise<ServiceTransverse> {
  const d = exigerDefinition(p.code);
  exigerRegionLocale(ctx, p.region);
  const l = await lireVerrouille(c, p.code, p.region);
  if (!/^[0-9a-f]{64}$/.test(p.rapport.empreinte))
    throw new ErreurMetier('VALIDATION_FAILED', 400, 'empreinte SHA-256 du rapport attendue');
  if (p.rapport.resultat === 'REUSSI') {
    const manquants = essaisRequis(d).filter((e) => !p.rapport.couverts.includes(e));
    if (manquants.length > 0)
      throw new ErreurMetier('SERVICE_TESTS_INCOMPLETE', 422, `SVC-13 : essais non couverts : ${manquants.join(', ')}`);
  }
  const r = await c
    .query<LigneService>(
      `UPDATE services_transverses SET resultat_tests = $3, tests_le = now(), tests_reference = $4,
              tests_empreinte = $5, tests_couverts = $6::jsonb, maj_le = now()
        WHERE code = $1 AND region = $2 RETURNING ${COLONNES}`,
      [
        p.code,
        p.region,
        p.rapport.resultat,
        p.rapport.reference,
        p.rapport.empreinte,
        JSON.stringify([...p.rapport.couverts].sort()),
      ],
    )
    .catch((e: unknown) => {
      const { code, constraint } = e as { code?: string; constraint?: string };
      if (code === '23514' && constraint?.endsWith('_sans_secret') === true)
        throw new ErreurMetier('VALIDATION_FAILED', 400, 'ADM-12 : le texte saisi ressemble à un secret');
      throw e;
    });
  await auditer(c, {
    auteur: x.auteur,
    action: p.rapport.resultat === 'REUSSI' ? 'service.essais_reussis' : 'service.essais_echoues',
    ressource: `service/${p.code}/${p.region}`,
    avant: { resultat: l.resultat_tests },
    apres: { resultat: p.rapport.resultat, reference: p.rapport.reference, etat: l.etat },
  });
  const m = r.rows[0];
  if (m === undefined) throw new Error('service disparu');
  return enService(m);
}

/** SVC-13 : activation d'un service dans la région, seulement après réussite de ses essais ; échec fermé pour le Bridge. */
export async function activerService(
  c: Client,
  x: Contexte,
  ctx: ContexteServices,
  p: { readonly code: string; readonly region: string },
): Promise<ServiceTransverse> {
  const d = exigerDefinition(p.code);
  exigerRegionLocale(ctx, p.region);
  const l = await lireVerrouille(c, p.code, p.region);
  if (p.code === 'bridge') {
    const manque = modalitesBridgeManquantes(ctx.modalitesBridge);
    if (manque.length > 0)
      throw new ErreurMetier(
        'BRIDGE_MODALITIES_MISSING',
        409,
        `D33, E-36 : modalités du MOA non fournies (${manque.join(', ')}) ; le Bridge reste désactivé`,
      );
    // Même fournies, la base refuse l'état actif : lever ce verrou est une migration, après réponse écrite du MOA.
    throw new ErreurMetier(
      'BRIDGE_LOCKED',
      409,
      'D33 : verrou du Bridge levé seulement par une migration décidée par le MOA',
    );
  }
  if (l.etat === 'ACTIF') return enService(l);
  const manquants = essaisRequis(d).filter((e) => !l.tests_couverts.includes(e));
  if (l.resultat_tests !== 'REUSSI' || manquants.length > 0)
    throw new ErreurMetier(
      'SERVICE_TESTS_REQUIRED',
      409,
      `SVC-13 : activation refusée sans essais réussis dans la région${manquants.length > 0 ? ` (manquants : ${manquants.join(', ')})` : ''}`,
    );
  const app = await c.query<{ etat: string; organisation_id: string }>(
    'SELECT etat, organisation_id FROM applications WHERE id = $1 FOR SHARE',
    [l.application_id],
  );
  const a = app.rows[0];
  if (a === undefined || ETATS_FERMES.includes(a.etat))
    throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application du service introuvable');
  await (ctx.cycle ?? cycleParDefaut).activer(c, x, l.application_id, a.etat);
  const r = await c.query<LigneService>(
    `UPDATE services_transverses SET etat = 'ACTIF', active_par = $3, active_le = now(), maj_le = now()
      WHERE code = $1 AND region = $2 RETURNING ${COLONNES}`,
    [p.code, p.region, x.auteur],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'service.active',
    ressource: `service/${p.code}/${p.region}`,
    avant: { etat: l.etat },
    apres: { etat: 'ACTIF', essais: l.tests_reference },
  });
  const m = r.rows[0];
  if (m === undefined) throw new Error('service disparu');
  return enService(m);
}

/** SVC-13 : désactivation sans effet sur les sites ; n'agit que sur l'application du service. */
export async function desactiverService(
  c: Client,
  x: Contexte,
  ctx: ContexteServices,
  p: { readonly code: string; readonly region: string; readonly motif?: string },
): Promise<ServiceTransverse> {
  exigerDefinition(p.code);
  exigerRegionLocale(ctx, p.region);
  const l = await lireVerrouille(c, p.code, p.region);
  if (l.etat === 'INACTIF') return enService(l);
  const app = await c.query<{ etat: string }>('SELECT etat FROM applications WHERE id = $1 FOR SHARE', [
    l.application_id,
  ]);
  if (app.rows[0] !== undefined)
    await (ctx.cycle ?? cycleParDefaut).desactiver(c, x, l.application_id, app.rows[0].etat);
  const r = await c
    .query<LigneService>(
      `UPDATE services_transverses SET etat = 'INACTIF', desactive_par = $3, desactive_le = now(),
              motif_desactivation = $4, maj_le = now()
        WHERE code = $1 AND region = $2 RETURNING ${COLONNES}`,
      [p.code, p.region, x.auteur, p.motif ?? null],
    )
    .catch((e: unknown) => {
      const { code, constraint } = e as { code?: string; constraint?: string };
      if (code === '23514' && constraint?.endsWith('_sans_secret') === true)
        throw new ErreurMetier('VALIDATION_FAILED', 400, 'ADM-12 : le texte saisi ressemble à un secret');
      throw e;
    });
  await auditer(c, {
    auteur: x.auteur,
    action: 'service.desactive',
    ressource: `service/${p.code}/${p.region}`,
    avant: { etat: l.etat },
    apres: { etat: 'INACTIF' },
  });
  const m = r.rows[0];
  if (m === undefined) throw new Error('service disparu');
  return enService(m);
}

export interface VueService {
  readonly code: string;
  readonly titre: string;
  readonly ticket: string;
  readonly essaisRequis: readonly string[];
  readonly etat: 'NON_ENREGISTRE' | 'INACTIF' | 'ACTIF';
  readonly service: ServiceTransverse | undefined;
}

/** Tout le catalogue, avec l'état de chaque service dans la région (un service absent est NON_ENREGISTRE). */
export async function listerServices(pool: pg.Pool, region: string): Promise<VueService[]> {
  const r = await pool.query<LigneService>(`SELECT ${COLONNES} FROM services_transverses WHERE region = $1`, [region]);
  const parCode = new Map(r.rows.map((l) => [l.code, enService(l)]));
  return CATALOGUE_SERVICES.map((d) => {
    const s = parCode.get(d.code);
    return {
      code: d.code,
      titre: d.titre,
      ticket: d.ticket,
      essaisRequis: essaisRequis(d),
      etat: s?.etat ?? 'NON_ENREGISTRE',
      service: s,
    };
  });
}
