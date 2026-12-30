import { createHash, type KeyObject } from 'node:crypto';
import 'reflect-metadata';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  type ArgumentsHost,
  Body,
  Catch,
  type CanActivate,
  Controller,
  applyDecorators,
  type ExceptionFilter,
  type ExecutionContext,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Query,
  Req,
  Res,
  SetMetadata,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory, Reflector } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'iovalkey';
import type pg from 'pg';
import { creerCrochet, verifierDestination, type ConfigCrochets } from '../domaine/crochets.js';
import { ErreurMetier } from '../domaine/erreurs.js';
import { listerActions, metriquesDisjoncteur } from '../domaine/remediation.js';
import { restaurer, supprimerSelonRetention, telecharger, type MoteurSauvegardes } from '../domaine/sauvegardes.js';
import { enregistrerExercicePerteDeSite } from '../domaine/sauvegardes-exercices.js';
import { restaurerApplication, type SourceVerifiable } from '../domaine/sauvegardes-restauration.js';
import {
  authentifierJeton,
  creerJeton,
  exigerPortee,
  formeValide,
  type JetonPublic,
  type Portee,
  type PrincipalJeton,
  revoquerJeton,
} from '../domaine/jetons-api.js';
import {
  demanderAction,
  demanderCreation,
  demanderMiseAJour,
  type ActionApplication,
  type Moteur,
} from '../domaine/applications.js';
import { appliquerChoixApplication, manifesteAvecChoix } from '../domaine/hors-connexion-choix.js';
import { creerTache, lireTache, type Tache } from '../domaine/taches.js';
import {
  demanderEnvoi,
  demarrerPurgeReservations,
  promouvoir,
  urlEnvoiUnique,
  urlsFractionnees,
  type ConfigMedias,
} from '../domaine/envoi-presigne.js';
import { servirMedia } from '../domaine/service-medias.js';
import { chargerListeExtensions, listerExtensions } from '../domaine/extensions.js';
import { creerExtensionSousContrainte, lireChainePem } from '../domaine/pki.js';
import {
  adhesion,
  creerJetonInscription,
  inscrire,
  listerNoeuds,
  signaler,
  type ActionNoeud,
  type PorteGrappe,
} from '../domaine/noeuds.js';
import { compteActif } from '../domaine/compte-plateforme.js';
import { capacitesMontantes, enregistrerMesures } from '../domaine/mesures-montantes.js';
import { activer, sessionSecours } from '../domaine/secours.js';
import {
  consommerRetourDeRealm,
  debuterConnexion,
  effacerTemoin,
  lireTemoin,
  listerSessions,
  ouvrirSession,
  revoquerSession,
  sessionEncoreValide,
  TEMOIN_CONNEXION,
  TEMOIN_LOCATAIRE,
  TEMOIN_SESSION,
  temoinConnexion,
  temoinSession,
  validerSession,
  type ConfigConnexion,
} from '../domaine/sessions.js';
import { exporterCsv, exporterJson, lireMesures, releveConsommation } from '../domaine/consommation.js';
import { reactiverApplications, suspendreApplications } from '../domaine/suspension-locataire.js';
import { changerEtatOrganisation, creerOrganisation, type Contexte } from '../domaine/organisations.js';
import { autoriser, type Attribution, type Condition, type Role } from '@souverainnet/contracts';
import { refusProdOidc, VerificateurOidc } from './oidc.js';
import { exigerHorlogeFiable, type GardeHorloge } from '../domaine/horloge-fiable.js';
import { garderRequete, type EtatQuorum } from '../domaine/reconstruction-quorum.js';
import { transaction, type Client } from '../donnees/base.js';
import { auditer } from '../donnees/audit.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { executerUneFois } from '../donnees/idempotence.js';
import { entetesDebit, LimiteurDebit, politiqueReglable, POLITIQUES, type Politique } from './debit.js';
import {
  construirePage,
  filtres,
  horodatage,
  lirePage,
  type TrousseauCurseurs,
  controlerTrousseau,
} from './pagination.js';
import { correlationDe, enProbleme, TYPE_PROBLEME } from './problemes.js';
import { creerControleurChangements } from './routes-changements.js';
import { creerControleursMaintenance } from './maintenance.js';
import { PLATEFORME as FLUX_PLATEFORME, RelaisTempsReel } from './temps-reel.js';
import { validerCorps } from './validation.js';
import { creerControleurDerogations } from './derogations-routes.js';
import { creerControleurDepotsSources, type ConfigDepotsSources } from './depots-sources.js';
import { creerControleurReglages } from './reglages-plateforme-routes.js';
import { serviceReglages } from '../domaine/reglages-plateforme.js';
import { creerControleurSitesStatiques } from './sites-statiques.js';
import { creerControleurPortail } from './portail-clients.js';
import { inscrireOuRetrouver, principalDeSessionLocataire } from '../domaine/inscription-locataires.js';
import { creerControleurAcces } from './acces.js';
import { creerControleurHorsConnexion } from './hors-connexion.js';
import { creerControleurChoixHorsConnexion } from './hors-connexion-choix.js';
import { creerControleurDomaines } from './domaines.js';
import { creerControleurIdentiteVisiteurs } from './identite-visiteurs.js';
import { creerControleurPontCourriel } from './pont-courriel.js';
import { creerControleurServicesTransverses } from './services-transverses.js';
import { creerControleurFacturation } from './facturation.js';
import { entetesVersion } from './versions.js';

/**
 * Plan de contrôle — règles transverses (T1-08) :
 *  API-02 erreurs RFC 9457 + corrélation sur toute réponse ; API-03 curseurs signés, filtres explicites,
 *  ISO 8601 ; API-04 Idempotency-Key obligatoire sur toute écriture, 202 + tâche ; API-05 jetons à portée,
 *  limitation de débit, versions maintenues ; API-06 temps réel et crochets signés.
 * Les comptes OIDC (Keycloak, E-31) et la matrice des droits (E-32) arrivent au ticket T1-09 : d'ici là,
 * seuls les jetons d'API authentifient, et une route sans portée déclarée est refusée (échec fermé).
 */
export type Profil = 'dev' | 'prod';

export interface ConfigApi {
  readonly profil: Profil;
  /** Pool sous le rôle applicatif sans privilège (souverain_app). */
  readonly pool: pg.Pool;
  /** Valkey : seaux de débit et publication (ADR-09). Obligatoire en production. */
  readonly valkey?: Redis;
  /** Connexion Valkey dédiée aux abonnements (mode abonné). Obligatoire en production. */
  readonly abonneValkey?: Redis;
  readonly curseurs: TrousseauCurseurs;
  /** Vérification des jetons Keycloak (E-31) : requise pour toute route de plateforme ; obligatoire en prod. */
  readonly oidc?: VerificateurOidc;
  /** ADM-05 : connexion du panneau (code + PKCE) et sessions par témoin ; absent : aucune session. */
  readonly connexion?: ConfigConnexion;
  /**
   * D32 : connexion du PORTAIL DES CLIENTS (realm « locataires », inscription ouverte, docs/exploitation/portail-clients.md).
   * Absent : aucun portail, aucune session de client. L'émetteur doit figurer parmi ceux de `oidc` avec le realm « locataires ».
   */
  readonly connexionLocataires?: ConfigConnexion;
  readonly crochets: ConfigCrochets;
  /** Origines web admises pour le flux temps réel (CSWSH) ; aucune par défaut. */
  readonly originesTempsReel?: readonly string[];
  /** Intervalle du battement temps réel (ping et revalidation du principal), 30 s par défaut. */
  readonly battementTempsReel?: number;
  /** Espace de nommage Valkey (clés de débit, canaux temps réel) ; « souverain » par défaut. */
  readonly espaceValkey?: string;
  /** Octets en attente au-delà desquels un client temps réel trop lent est déconnecté (1 Mio par défaut). */
  readonly tamponTempsReel?: number;
  readonly journal?: (niveau: 'info' | 'alerte' | 'erreur', message: string, champs?: Record<string, unknown>) => void;
  readonly horloge?: () => Date;
  /**
   * AUT-15 (T3-12) : garde d'horloge du nœud. Présente, les sessions du panneau et les jetons OIDC échouent fermés
   * (503 HORLOGE_INCERTAINE) quand l'horloge est incertaine, et les échéances de session se jugent à la borne HAUTE
   * (`tard` : jamais trop tard). Absente : `horloge` seule, comportement inchangé.
   */
  readonly gardeHorloge?: GardeHorloge;
  /**
   * CLU-22 (T3-09) : lecture de l'état de reconstruction du plan de contrôle. Présente, `garderRequete` s'applique avant
   * toute route (503 RECONSTRUCTION_READ_ONLY / RECONSTRUCTION_IN_PROGRESS, et échec fermé si l'état est illisible).
   */
  readonly etatQuorum?: () => Promise<EtatQuorum>;
  /** DNS-01 (D34) : clés publiques Ed25519 de confiance de la liste signée des extensions ; absent : aucun chargement. */
  readonly clesConfiguration?: readonly KeyObject[];
  /**
   * PKI-06, E-18 : chaîne publiée active (racine et intermédiaires, PEM, jamais de clé privée). POST /extensions
   * ne crée une extension que si chaque autorité de cette chaîne la couvre ; sans chaîne configurée (absente ou
   * vide), la création est refusée (422 EXTENSION_CHAIN_REQUIRED), dans tous les profils : aucun contournement.
   */
  readonly chainePubliee?: readonly string[];
  /** CLU-04, E-20 : accès à la grappe de la région (jetons d'amorçage, nœuds) ; absent : aucune adhésion. */
  readonly grappe?: PorteGrappe;
  /** T2-11 : moteur de déploiement (APP-01 à APP-06) ; absent : les routes `/applications` répondent 503. */
  readonly moteur?: Moteur;
  /** APP-03, APP-05, APP-06 : dépôt de code et de base, construction BuildKit, import de base ; absent : routes /depots-sources en 501. */
  readonly depotsSources?: ConfigDepotsSources;
  /** DAT-10 à DAT-12 : stockage des médias (envoi présigné, promotion, service) ; absent : routes en 503. */
  readonly medias?: ConfigMedias;
  /** T3-03 : service de sauvegarde (BAK-01, BAK-02, BAK-04) ; absent : routes de sauvegarde en 503, rien n'est simulé. */
  readonly sauvegardes?: MoteurSauvegardes;
  /**
   * T4-03 : dossier des installateurs légers de l'accès sans installation (`SOUVERAIN_INSTALLEURS_DIR`), avec
   * `installeurs.json` ; absent, aucun installateur n'est proposé (`disponible: false`).
   */
  readonly installeursDir?: string;
  /** E-14 §2 : plages publiques du MOA (CIDR) où un A/AAAA de locataire peut pointer ; absentes, tout A/AAAA est refusé. */
  readonly plagesPubliquesMoa?: readonly string[];
}

/**
 * Le profil prod refuse de démarrer avec un confort de développement (docs/securite/verrouillage.md, règle 2).
 */
export function controlerConfig(c: ConfigApi): void {
  controlerTrousseau(c.curseurs);
  if (c.crochets.cleMaitresse.length < 32) throw new Error('clé maîtresse des crochets trop courte');
  if (c.profil !== 'prod') return;
  const refus: string[] = [];
  if (c.valkey === undefined || c.abonneValkey === undefined) refus.push('Valkey requis (débit partagé, temps réel)');
  if (c.oidc === undefined) refus.push('vérification des jetons Keycloak requise (E-31)');
  else refus.push(...refusProdOidc(c.oidc));
  if (c.connexion !== undefined) {
    const x = c.connexion;
    if (![x.issuer, x.redirection, x.origine, x.jetonUrl ?? 'https://'].every((u) => u.startsWith('https://')))
      refus.push('connexion du panneau : https requis (témoins Secure, ADM-05)');
    if (c.oidc?.emetteurs.some((e) => e.issuer === x.issuer && e.realm === 'plateforme') !== true)
      refus.push('connexion du panneau : l’émetteur doit être celui du realm plateforme vérifié');
  }
  if (c.connexionLocataires !== undefined) {
    const x = c.connexionLocataires;
    if (![x.issuer, x.redirection, x.origine, x.jetonUrl ?? 'https://'].every((u) => u.startsWith('https://')))
      refus.push('connexion du portail des clients : https requis (témoins Secure)');
    if (c.oidc?.emetteurs.some((e) => e.issuer === x.issuer && e.realm === 'locataires') !== true)
      refus.push('connexion du portail des clients : l’émetteur doit être celui du realm locataires vérifié');
  }
  if (c.crochets.politique.exceptionsPourEssai.length > 0) refus.push('exceptions de sortie réservées aux essais');
  if (c.crochets.politique.proxy === undefined) refus.push('proxy de sortie requis (SVC-11, E-14)');
  if (c.crochets.politique.plagesInternes.length === 0)
    refus.push('plages internes du MOA requises pour la garde de sortie (E-14 : grappe, gestion, stockage, nœuds)');
  if ([c.curseurs.courante, ...(c.curseurs.precedentes ?? [])].some((k) => k.cle.equals(c.crochets.cleMaitresse)))
    refus.push('la clé des curseurs doit différer de la clé maîtresse des crochets');
  if (refus.length > 0) throw new Error(`profil prod refusé : ${refus.join(' ; ')}`);
}

export interface Requete extends FastifyRequest {
  souverain?: { correlation: string; principal?: PrincipalJeton; plateforme?: PrincipalPlateforme };
}

const CONFIG = Symbol('config');
const LIMITEUR = Symbol('limiteur');
const PORTEE = 'souverain:portee';
const PLATEFORME = 'souverain:plateforme';
/**
 * ADM-01 : route de la plateforme — jeton Keycloak du realm « plateforme » seulement, action de la table des
 * droits (contracts/droits.yaml) évaluée à chaque requête sur les rôles ACTUELS du compte en base.
 */
const CONDITIONS_GEREES = 'souverain:conditions-gerees';
const PUBLIQUE = 'souverain:publique';
/** Route sans authentification (activation de secours) : seulement limitée en débit par adresse. */
const Publique = (politique: Politique): MethodDecorator => SetMetadata(PUBLIQUE, politique);
/** `propre` : la route ne porte que sur les objets du compte lui-même (portée « propre » de la table). */
const PROPRE = 'souverain:propre';
const Plateforme = (action: string, gerees: readonly Condition[] = [], propre = false): MethodDecorator =>
  applyDecorators(SetMetadata(PLATEFORME, action), SetMetadata(CONDITIONS_GEREES, gerees), SetMetadata(PROPRE, propre));

export interface PrincipalPlateforme {
  readonly genre: 'plateforme';
  readonly sujet: string;
  readonly utilisateurId: string;
  readonly attributions: readonly Attribution[];
  /** Conditions de la table des droits que la route applique elle-même (ex. hors_super_admin). */
  readonly conditions: readonly Condition[];
  /** ADM-05 : session du panneau qui porte la requête (absente pour un jeton Bearer). */
  readonly session?: string;
}

const contextePlateforme = (r: Requete): Contexte & { plateforme: PrincipalPlateforme } => {
  const p = r.souverain?.plateforme;
  if (p === undefined) throw new ErreurMetier('UNAUTHENTICATED', 401, 'authentification requise');
  return { auteur: `oidc:${p.sujet}`, correlation: r.souverain?.correlation ?? '', adresse: r.ip, plateforme: p };
};
/** API-05 : portée exigée par la route ; une route sans portée est refusée (échec fermé). */
const Exige = (p: Portee): MethodDecorator => SetMetadata(PORTEE, p);

const contexteDe = (r: Requete): Contexte & { principal: PrincipalJeton } => {
  const s = r.souverain;
  if (s?.principal === undefined) throw new ErreurMetier('UNAUTHENTICATED', 401, 'authentification requise');
  return { auteur: `jeton:${s.principal.id}`, correlation: s.correlation, adresse: r.ip, principal: s.principal };
};

/** Clé de limitation d'une adresse : IPv4 entière, IPv6 ramenée à son /64 (un client en détient un entier). */
export function cleAdresse(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (v4 !== undefined) return v4;
  const [tete = '', queue = ''] = ip.split('::');
  const g = tete === '' ? [] : tete.split(':');
  const d = queue === '' ? [] : queue.split(':');
  const plein = ip.includes('::') ? [...g, ...Array<string>(8 - g.length - d.length).fill('0'), ...d] : g;
  return `${plein
    .slice(0, 4)
    .map((x) => x.replace(/^0+(?=.)/, '').toLowerCase())
    .join(':')}::/64`;
}

const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Un identifiant mal formé désigne une ressource introuvable (404), jamais une erreur interne (S4-3). */
const identifiant = (id: string, code = 'NOT_FOUND'): string => {
  if (!UUID7.test(id)) throw new ErreurMetier(code, 404, 'ressource introuvable');
  return id;
};

/** API-04 : toute écriture porte une clé d'idempotence UUID. */
function exigerCle(req: Requete): void {
  const cle = req.headers['idempotency-key'];
  if (cle === undefined) throw new ErreurMetier('IDEMPOTENCY_KEY_REQUIRED', 400, 'en-tête Idempotency-Key obligatoire');
  if (typeof cle !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(cle))
    throw new ErreurMetier('IDEMPOTENCY_KEY_INVALID', 400, 'Idempotency-Key doit être un UUID');
}

const jeton = (entete: string | undefined): string | undefined => /^Bearer (\S{1,8192})$/.exec(entete ?? '')?.[1];

/**
 * AUT-15 : instant servant à juger une échéance de session. Avec la garde d'horloge : borne HAUTE, et échec fermé si
 * l'horloge est incertaine ; sans elle : l'horloge de l'application.
 */
function maintenantSur(config: ConfigApi, usage: string): Date {
  if (config.gardeHorloge === undefined) return (config.horloge ?? (() => new Date()))();
  return exigerHorlogeFiable(config.gardeHorloge, usage).tard;
}

/** Authentification, portée et limitation de débit, dans cet ordre ; l'anonyme est limité par adresse. */
@Injectable()
class Garde implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflecteur: Reflector,
    @Inject(CONFIG) private readonly config: ConfigApi,
    @Inject(LIMITEUR) private readonly limiteur: LimiteurDebit,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Requete>();
    const rep = ctx.switchToHttp().getResponse<FastifyReply>();
    // CLU-22 : pendant la reconstruction du plan de contrôle, aucune route n'est servie hors de ce que l'état permet.
    if (this.config.etatQuorum !== undefined) await garderRequete(this.config.etatQuorum, req.method);
    const publique = this.reflecteur.get<Politique | undefined>(PUBLIQUE, ctx.getHandler());
    if (publique !== undefined) {
      await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, publique);
      if (req.method !== 'GET') exigerCle(req);
      return true;
    }
    const action = this.reflecteur.get<string | undefined>(PLATEFORME, ctx.getHandler());
    const portee = this.reflecteur.get<Portee | undefined>(PORTEE, ctx.getHandler());
    // Route mixte (plateforme et locataire) : le genre du jeton décide ; un JWT relève toujours de la plateforme.
    const brutJwt = jeton(req.headers.authorization);
    // Sans en-tête Authorization, un témoin de session du panneau (ADM-05) relève aussi de la plateforme.
    const plateformeJeton =
      brutJwt !== undefined
        ? VerificateurOidc.estJwt(brutJwt) || brutJwt.startsWith('sec_')
        : lireTemoin(req.headers.cookie, TEMOIN_SESSION) !== undefined;
    if (action !== undefined && (portee === undefined || plateformeJeton))
      return this.plateforme(req, rep, action, ctx.getHandler());
    if (portee === undefined) throw new ErreurMetier('FORBIDDEN', 403, 'route sans portée déclarée');
    const brut = jeton(req.headers.authorization);
    // D32 : sans en-tête Authorization, la session d'un client du portail (témoin distinct de celui du panneau) vaut un jeton
    // d'organisation. Elle ne sert JAMAIS une route de plateforme (branche ci-dessus : témoin du panneau seulement).
    if (brut === undefined && this.config.connexionLocataires !== undefined) {
      const temoinClient = lireTemoin(req.headers.cookie, TEMOIN_LOCATAIRE);
      if (temoinClient !== undefined)
        return this.parSessionLocataire(req, rep, portee, temoinClient, this.config.connexionLocataires);
    }
    // Sans jeton bien formé, l'appelant est limité AVANT toute requête à la base (S4-4).
    if (brut === undefined || !formeValide(brut)) {
      await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.anonyme);
      throw brut === undefined
        ? new ErreurMetier('UNAUTHENTICATED', 401, 'jeton d’API requis (Authorization: Bearer)')
        : new ErreurMetier('TOKEN_INVALID', 401, 'jeton absent, invalide, expiré ou révoqué');
    }
    await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.preAuthentification, false);
    let principal: PrincipalJeton;
    try {
      principal = await authentifierJeton(this.config.pool, brut);
    } catch (e) {
      await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.anonyme);
      throw e;
    }
    const lecture = req.method === 'GET' || req.method === 'HEAD';
    // Deux seaux : le jeton, et l'organisation entière (multiplier les jetons ne multiplie pas le débit, S3-3).
    await this.limiter(rep, `jeton:${principal.id}`, lecture ? POLITIQUES.lecture : POLITIQUES.ecriture);
    await this.limiter(
      rep,
      `organisation:${principal.organisationId}`,
      lecture ? POLITIQUES.organisationLecture : POLITIQUES.organisationEcriture,
      false,
    );
    exigerPortee(principal, portee);
    req.souverain = { correlation: req.souverain?.correlation ?? '', principal };
    if (!lecture && req.method !== 'OPTIONS') exigerCle(req);
    return true;
  }

  /** Authentification Keycloak (E-31), compte en base, droit de la table (ADM-01), débit, idempotence. */
  private async plateforme(
    req: Requete,
    rep: FastifyReply,
    action: string,
    handler: ReturnType<ExecutionContext['getHandler']>,
  ): Promise<boolean> {
    const brut = jeton(req.headers.authorization);
    // SEC-07 : session du compte de secours — indépendante de Keycloak ; chaque requête est auditée.
    if (brut?.startsWith('sec_') === true) {
      await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.preAuthentification, false);
      const s = await sessionSecours(this.config.pool, brut).catch(async (e: unknown) => {
        await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.anonyme);
        throw e;
      });
      const attributions: Attribution[] = [{ role: 'super_administrateur', organisationId: null }];
      const d = autoriser(attributions, action, { organisationId: null });
      if (!d.permis) throw new ErreurMetier('FORBIDDEN', 403, `droit requis : ${action}`);
      if (d.conditions.length > 0)
        throw new ErreurMetier('APPROVAL_REQUIRED', 403, `condition requise : ${d.conditions.join(', ')}`);
      await transaction(this.config.pool, (c) =>
        auditer(c, {
          auteur: `secours:${s.session}`,
          action: 'secours.utilisation',
          ressource: `${req.method} ${req.url.split('?')[0] ?? ''}`,
          adresse: req.ip,
        }),
      );
      req.souverain = {
        correlation: req.souverain?.correlation ?? '',
        plateforme: {
          genre: 'plateforme',
          sujet: `secours-${s.session}`,
          utilisateurId: s.utilisateurId,
          attributions,
          conditions: [],
        },
      };
      if (req.method !== 'GET' && req.method !== 'HEAD') exigerCle(req);
      return true;
    }
    const temoin = lireTemoin(req.headers.cookie, TEMOIN_SESSION);
    if (brut === undefined && temoin !== undefined && this.config.connexion !== undefined)
      return this.parSession(req, rep, action, handler, temoin, this.config.connexion);
    if (brut === undefined || !VerificateurOidc.estJwt(brut)) {
      await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.anonyme);
      throw new ErreurMetier(
        'UNAUTHENTICATED',
        401,
        'jeton d’identité de la plateforme requis (Authorization: Bearer)',
      );
    }
    await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.preAuthentification, false);
    const oidc = this.config.oidc;
    if (oidc === undefined) throw new ErreurMetier('UNAUTHENTICATED', 401, 'aucun fournisseur d’identité configuré');
    let j: Awaited<ReturnType<VerificateurOidc['verifier']>>;
    // AUT-15 : l'expiration d'un jeton ne se juge pas sur une horloge incertaine (échec fermé).
    if (this.config.gardeHorloge !== undefined)
      exigerHorlogeFiable(this.config.gardeHorloge, 'vérification d’un jeton OIDC');
    try {
      j = await oidc.verifier(brut);
    } catch (e) {
      await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.anonyme);
      throw e;
    }
    if (j.realm !== 'plateforme') throw new ErreurMetier('FORBIDDEN', 403, 'réservé aux comptes de la plateforme');
    const lecture = req.method === 'GET' || req.method === 'HEAD';
    // Débit du compte AVANT la lecture en base (un compte non provisionné ne fait pas lire la base sans limite).
    await this.limiter(rep, `oidc:${j.sujet}`, lecture ? POLITIQUES.lecture : POLITIQUES.ecriture);
    const l = await compteActif(this.config.pool, j.sujet);
    if (!l) throw new ErreurMetier('ACCOUNT_NOT_PROVISIONED', 403, 'compte de la plateforme inconnu ou suspendu');
    const { attributions, conditions } = this.droits(l.roles, action, handler);
    req.souverain = {
      correlation: req.souverain?.correlation ?? '',
      plateforme: { genre: 'plateforme', sujet: j.sujet, utilisateurId: l.id, attributions, conditions },
    };
    if (!lecture) exigerCle(req);
    return true;
  }

  /** ADM-01 : droit de la table sur les rôles actuels ; conditions non gérées par la route → 403. */
  private droits(
    roles: readonly Role[],
    action: string,
    handler: ReturnType<ExecutionContext['getHandler']>,
  ): { attributions: Attribution[]; conditions: readonly Condition[] } {
    const attributions = roles.map((role) => ({ role, organisationId: null }));
    const propre = this.reflecteur.get<boolean | undefined>(PROPRE, handler) === true;
    const d = autoriser(attributions, action, { organisationId: null, propre });
    if (!d.permis) throw new ErreurMetier('FORBIDDEN', 403, `droit requis : ${action}`);
    const gerees = this.reflecteur.get<readonly Condition[] | undefined>(CONDITIONS_GEREES, handler) ?? [];
    const nonGerees = d.conditions.filter((c) => !gerees.includes(c));
    if (nonGerees.length > 0)
      throw new ErreurMetier('APPROVAL_REQUIRED', 403, `condition requise : ${nonGerees.join(', ')}`);
    return { attributions, conditions: d.conditions };
  }

  /**
   * ADM-05 : session du panneau par témoin. Écriture admise seulement depuis l'origine du panneau (CSRF, en plus
   * de SameSite=Strict) ; session valide et prolongée en une instruction ; droits relus à chaque requête.
   */
  private async parSession(
    req: Requete,
    rep: FastifyReply,
    action: string,
    handler: ReturnType<ExecutionContext['getHandler']>,
    temoin: string,
    connexion: ConfigConnexion,
  ): Promise<boolean> {
    const lecture = req.method === 'GET' || req.method === 'HEAD';
    if (!lecture && req.headers.origin !== connexion.origine)
      throw new ErreurMetier('CSRF_REFUSED', 403, 'origine de la requête refusée');
    await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.preAuthentification, false);
    const maintenant = maintenantSur(this.config, 'validation d’une session du panneau');
    const s = await validerSession(this.config.pool, temoin, maintenant).catch(async (e: unknown) => {
      // Le témoin d'une session expirée ou révoquée est effacé du navigateur.
      void rep.header('set-cookie', effacerTemoin(TEMOIN_SESSION));
      await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.anonyme);
      throw e;
    });
    await this.limiter(rep, `oidc:${s.sujet}`, lecture ? POLITIQUES.lecture : POLITIQUES.ecriture);
    const l = await compteActif(this.config.pool, s.sujet);
    if (!l) throw new ErreurMetier('ACCOUNT_NOT_PROVISIONED', 403, 'compte de la plateforme inconnu ou suspendu');
    const { attributions, conditions } = this.droits(l.roles, action, handler);
    req.souverain = {
      correlation: req.souverain?.correlation ?? '',
      plateforme: {
        genre: 'plateforme',
        sujet: s.sujet,
        utilisateurId: l.id,
        attributions,
        conditions,
        session: s.session,
      },
    };
    if (!lecture) exigerCle(req);
    return true;
  }

  /**
   * D32 : session d'un client du portail. Écriture admise seulement depuis l'origine du portail (CSRF, en plus de SameSite=Strict) ;
   * le principal est celui d'un propriétaire de SON organisation (portées du rôle actuel, jamais `jetons:gerer`) ; organisation
   * suspendue : 403 (ADM-08). Mêmes seaux de débit que pour un jeton (par session et par organisation).
   */
  private async parSessionLocataire(
    req: Requete,
    rep: FastifyReply,
    portee: Portee,
    temoin: string,
    connexion: ConfigConnexion,
  ): Promise<boolean> {
    const lecture = req.method === 'GET' || req.method === 'HEAD';
    if (!lecture && req.headers.origin !== connexion.origine)
      throw new ErreurMetier('CSRF_REFUSED', 403, 'origine de la requête refusée');
    await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.preAuthentification, false);
    const maintenant = maintenantSur(this.config, 'validation d’une session du portail');
    let principal: PrincipalJeton;
    try {
      principal = await principalDeSessionLocataire(this.config.pool, temoin, maintenant);
    } catch (e) {
      if (e instanceof ErreurMetier && e.code === 'SESSION_EXPIRED')
        void rep.header('set-cookie', effacerTemoin(TEMOIN_LOCATAIRE));
      await this.limiter(rep, `ip:${cleAdresse(req.ip)}`, POLITIQUES.anonyme);
      throw e;
    }
    await this.limiter(rep, `jeton:${principal.id}`, lecture ? POLITIQUES.lecture : POLITIQUES.ecriture);
    await this.limiter(
      rep,
      `organisation:${principal.organisationId}`,
      lecture ? POLITIQUES.organisationLecture : POLITIQUES.organisationEcriture,
      false,
    );
    exigerPortee(principal, portee);
    req.souverain = { correlation: req.souverain?.correlation ?? '', principal };
    if (!lecture && req.method !== 'OPTIONS') exigerCle(req);
    return true;
  }

  private async limiter(rep: FastifyReply, cle: string, p: Politique, entetes = true): Promise<void> {
    const d = await this.limiteur.consommer(cle, p);
    if (entetes || !d.permis) void rep.headers(entetesDebit(p, d));
    if (!d.permis) throw new ErreurMetier('RATE_LIMITED', 429, 'trop de requêtes : réessayez après Retry-After');
  }
}

/** API-02 : toute erreur sort en application/problem+json, avec l'identifiant de corrélation. */
@Catch()
class Filtre implements ExceptionFilter {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}
  catch(e: unknown, hote: ArgumentsHost): void {
    const req = hote.switchToHttp().getRequest<Requete>();
    const rep = hote.switchToHttp().getResponse<FastifyReply>();
    repondreProbleme(this.config, req, rep, e);
  }
}

function repondreProbleme(config: ConfigApi, req: Requete, rep: FastifyReply, e: unknown): void {
  const correlation = req.souverain?.correlation ?? correlationDe(req.headers);
  const p = enProbleme(e, correlation, req.url.split('?')[0]);
  if (p.code === 'CONFLICT_RETRY') void rep.header('retry-after', '1');
  if (p.code === 'PUBLICATION_BUSY') void rep.header('retry-after', '5');
  if (p.status >= 500)
    config.journal?.('erreur', 'erreur interne', { correlation, nom: e instanceof Error ? e.name : typeof e });
  void rep.code(p.status).header('content-type', TYPE_PROBLEME).header('x-correlation-id', correlation).send(p);
}

const enJeton = (j: JetonPublic): Record<string, unknown> => ({
  id: j.id,
  nom: j.nom,
  portees: j.portees,
  expireLe: horodatage(j.expireLe),
  revoqueLe: j.revoqueLe === null ? null : horodatage(j.revoqueLe),
  creeLe: horodatage(j.creeLe),
});
const enTache = (t: Tache): Record<string, unknown> => ({
  id: t.id,
  type: t.type,
  etat: t.etat,
  tentatives: t.tentatives,
  creeLe: horodatage(t.creeLe),
  ...(t.erreurCode !== null ? { erreur: { code: t.erreurCode } } : {}),
});

/** API-04 : écriture idempotente ; la réponse rejouée est identique (masquée de tout secret, ADM-12). */
async function idempotent<T>(
  config: ConfigApi,
  req: Requete,
  operation: string,
  corps: unknown,
  travail: (c: Client, x: Contexte & { principal: PrincipalJeton }) => Promise<{ statut: number; reponse: T }>,
): Promise<{ statut: number; reponse: T; rejoue: boolean }> {
  const x = contexteDe(req);
  const cle = req.headers['idempotency-key'] as string;
  return executerUneFois(
    config.pool,
    { organisation: x.principal.organisationId, principal: `jeton:${x.principal.id}`, operation },
    cle,
    { params: req.params, corps },
    (c) => travail(c, x),
  );
}

function envoyer(
  rep: FastifyReply,
  r: { statut: number; reponse: unknown; rejoue: boolean },
  location?: string,
): unknown {
  void rep.code(r.statut);
  if (r.rejoue) void rep.header('idempotent-replayed', 'true');
  if (location !== undefined) void rep.header('location', location);
  return r.reponse;
}

/** ADM-09 : nombre maximal de mesures d'un export (au-delà : 413, l'appelant réduit la fenêtre). */
const LIGNES_EXPORT_MAX = 20_000;

const memeOrganisation = (x: { principal: PrincipalJeton }, organisationId: string): void => {
  // Cloisonnement : une autre organisation est introuvable, pas interdite (aucune fuite d'existence).
  identifiant(organisationId);
  if (x.principal.organisationId !== organisationId) throw new ErreurMetier('NOT_FOUND', 404, 'ressource introuvable');
};

@Controller('api/v1')
class ControleurOrganisations {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  @Get('organizations/:organisationId')
  @Exige('organisations:lire')
  async lire(@Req() req: Requete, @Param('organisationId') id: string): Promise<unknown> {
    memeOrganisation(contexteDe(req), id);
    const r = await this.config.pool.query<{
      id: string;
      nom: string;
      identifiant: string;
      etat: string;
      quotas: unknown;
      cree_le: Date;
    }>('SELECT id, nom, identifiant, etat, quotas, cree_le FROM organisations WHERE id = $1 AND supprime_le IS NULL', [
      id,
    ]);
    const o = r.rows[0];
    if (!o) throw new ErreurMetier('NOT_FOUND', 404, 'ressource introuvable');
    return {
      id: o.id,
      nom: o.nom,
      identifiant: o.identifiant,
      etat: o.etat,
      quotas: o.quotas,
      creeLe: horodatage(o.cree_le),
    };
  }

  /**
   * ADM-09 : consommation mesurée de l'organisation du jeton, sur ]depuis, jusqua] (rattachement par la fin de la
   * période). Cloisonnée : l'organisation du chemin doit être celle du jeton, sinon 404. Droit `facturation.lire`.
   */
  @Get('organizations/:organisationId/consumption')
  @Exige('consommation:lire')
  async consommation(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('organisationId') id: string,
    @Query() q: Record<string, unknown>,
  ): Promise<unknown> {
    memeOrganisation(contexteDe(req), id);
    for (const nom of Object.keys(q))
      if (!['depuis', 'jusqua', 'format'].includes(nom))
        throw new ErreurMetier('FILTER_UNKNOWN', 400, `paramètre non pris en charge : ${nom.slice(0, 64)}`);
    const date = (nom: 'depuis' | 'jusqua'): Date => {
      const v = q[nom];
      const d = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(v) ? new Date(v) : null;
      if (d === null || Number.isNaN(d.getTime()))
        throw new ErreurMetier('VALIDATION_FAILED', 400, `${nom} : horodatage ISO 8601 obligatoire`);
      return d;
    };
    const [depuis, jusqua] = [date('depuis'), date('jusqua')];
    if (!(depuis.getTime() < jusqua.getTime()))
      throw new ErreurMetier('VALIDATION_FAILED', 400, 'depuis doit précéder jusqua');
    if (jusqua.getTime() - depuis.getTime() > 366 * 86_400_000)
      throw new ErreurMetier('VALIDATION_FAILED', 400, 'fenêtre de 366 jours au plus');
    const format = q['format'] ?? 'json';
    if (format !== 'json' && format !== 'csv' && format !== 'releve')
      throw new ErreurMetier('VALIDATION_FAILED', 400, 'format : json, csv ou releve');
    if (format === 'releve')
      return { organisation: id, lignes: await releveConsommation(this.config.pool, id, depuis, jusqua) };
    const mesures = await lireMesures(this.config.pool, id, depuis, jusqua, LIGNES_EXPORT_MAX);
    if (mesures.length > LIGNES_EXPORT_MAX)
      throw new ErreurMetier('EXPORT_TOO_LARGE', 413, 'trop de mesures : réduire la fenêtre');
    if (format === 'csv') {
      void rep.header('content-type', 'text/csv; charset=utf-8');
      void rep.header('content-disposition', 'attachment; filename="consommation.csv"');
      return exporterCsv(mesures);
    }
    void rep.header('content-type', 'application/json; charset=utf-8');
    return exporterJson(id, mesures);
  }

  @Get('organizations/:organisationId/api-tokens')
  @Exige('jetons:gerer')
  async listerJetons(
    @Req() req: Requete,
    @Param('organisationId') id: string,
    @Query() q: Record<string, unknown>,
  ): Promise<unknown> {
    const x = contexteDe(req);
    memeOrganisation(x, id);
    const principal = `jeton:${x.principal.id}`;
    const d = lirePage(
      q,
      { actif: filtres.parmi('true', 'false') },
      this.config.curseurs,
      principal,
      'listerJetonsApi:id',
    );
    const r = await this.config.pool.query<{
      id: string;
      nom: string;
      portees: Portee[];
      expire_le: Date;
      revoque_le: Date | null;
      cree_le: Date;
    }>(
      `SELECT id, nom, portees, expire_le, revoque_le, cree_le FROM jetons_api
        WHERE organisation_id = $1 AND ($2::uuid IS NULL OR id > $2::uuid)
          AND ($3::text IS NULL OR ($3 = 'true') = (revoque_le IS NULL AND expire_le > now()))
        ORDER BY id LIMIT $4`,
      [id, d.position?.[0] ?? null, d.filtre['actif'] ?? null, d.limite + 1],
    );
    return construirePage(
      r.rows,
      d,
      this.config.curseurs,
      principal,
      'listerJetonsApi:id',
      (l) => [l.id],
      (l) =>
        enJeton({
          id: l.id,
          nom: l.nom,
          portees: l.portees,
          expireLe: l.expire_le,
          revoqueLe: l.revoque_le,
          creeLe: l.cree_le,
        }),
    );
  }

  @Post('organizations/:organisationId/api-tokens')
  @Exige('jetons:gerer')
  async creerJeton(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('organisationId') id: string,
    @Body() corps: unknown,
  ): Promise<unknown> {
    memeOrganisation(contexteDe(req), id);
    const n = validerCorps('creerJetonApi', corps) as { nom: string; portees: string[]; dureeJours: number };
    const r = await idempotent(this.config, req, 'creerJetonApi', corps, async (c, x) => {
      const { jeton, public: p } = await creerJeton(c, x, {
        organisationId: id,
        creePar: x.principal.utilisateurId,
        parent: { id: x.principal.id, portees: x.principal.portees },
        ...n,
      });
      return { statut: 201, reponse: { ...enJeton(p), id: p.id, jeton } };
    });
    return envoyer(rep, r, `/api/v1/organizations/${id}/api-tokens/${(r.reponse as { id: string }).id}`);
  }

  @Post('organizations/:organisationId/api-tokens/:jetonId/actions/revoquer')
  @HttpCode(200)
  @Exige('jetons:gerer')
  async revoquer(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('organisationId') id: string,
    @Param('jetonId') jetonId: string,
    @Body() corps: unknown,
  ): Promise<unknown> {
    memeOrganisation(contexteDe(req), id);
    identifiant(jetonId, 'TOKEN_NOT_FOUND');
    validerCorps('revoquerJetonApi', corps);
    const r = await idempotent(this.config, req, 'revoquerJetonApi', corps ?? null, async (c, x) => {
      await revoquerJeton(c, x, id, jetonId);
      const l = (
        await c.query<{ id: string; nom: string; portees: Portee[]; expire_le: Date; revoque_le: Date; cree_le: Date }>(
          'SELECT id, nom, portees, expire_le, revoque_le, cree_le FROM jetons_api WHERE id = $1',
          [jetonId],
        )
      ).rows[0];
      if (!l) throw new ErreurMetier('TOKEN_NOT_FOUND', 404, 'jeton introuvable');
      return {
        statut: 200,
        reponse: enJeton({
          id: l.id,
          nom: l.nom,
          portees: l.portees,
          expireLe: l.expire_le,
          revoqueLe: l.revoque_le,
          creeLe: l.cree_le,
        }),
      };
    });
    return envoyer(rep, r);
  }
}

@Controller('api/v1')
class ControleurTaches {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  @Get('jobs')
  @Exige('taches:lire')
  async lister(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
    const x = contexteDe(req);
    const principal = `jeton:${x.principal.id}`;
    const d = lirePage(
      q,
      {
        etat: filtres.parmi('EN_FILE', 'EN_COURS', 'COMPENSATION', 'REUSSIE', 'COMPENSEE', 'ANNULEE', 'ECHOUEE'),
        type: filtres.motif(/^[a-z]+\.[a-z_]+$/),
      },
      this.config.curseurs,
      principal,
      'listerTaches:-id',
    );
    const r = await this.config.pool.query<Parameters<typeof enLigneTache>[0]>(
      `SELECT id, organisation_id, type, etat, ressource_id, tentatives, erreur_code, cree_le FROM taches
        WHERE organisation_id = $1 AND ($2::uuid IS NULL OR id < $2::uuid)
          AND ($3::text IS NULL OR etat = $3) AND ($4::text IS NULL OR type = $4)
        ORDER BY id DESC LIMIT $5`,
      [
        x.principal.organisationId,
        d.position?.[0] ?? null,
        d.filtre['etat'] ?? null,
        d.filtre['type'] ?? null,
        d.limite + 1,
      ],
    );
    return construirePage(
      r.rows,
      d,
      this.config.curseurs,
      principal,
      'listerTaches:-id',
      (l) => [l.id],
      (l) => enTache(enLigneTache(l)),
    );
  }

  @Get('jobs/:tacheId')
  @Exige('taches:lire')
  @Plateforme('tache.lire')
  async lire(@Req() req: Requete, @Param('tacheId') id: string): Promise<unknown> {
    // Compte de la plateforme : ses tâches sont celles de la plateforme (organisation NULL), jamais d'un locataire.
    if (req.souverain?.plateforme !== undefined) {
      identifiant(id, 'JOB_NOT_FOUND');
      return enTache(await lireTache(this.config.pool, id, null));
    }
    const x = contexteDe(req);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))
      throw new ErreurMetier('JOB_NOT_FOUND', 404, 'tâche introuvable');
    return enTache(await lireTache(this.config.pool, id, x.principal.organisationId));
  }
}

const enLigneTache = (l: {
  id: string;
  organisation_id: string | null;
  type: string;
  etat: Tache['etat'];
  ressource_id: string | null;
  tentatives: number;
  erreur_code: string | null;
  cree_le: Date;
}): Tache => ({
  id: l.id,
  organisationId: l.organisation_id,
  type: l.type,
  etat: l.etat,
  ressourceId: l.ressource_id,
  tentatives: l.tentatives,
  erreurCode: l.erreur_code,
  creeLe: l.cree_le,
});

@Controller('api/v1')
class ControleurCrochets {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  @Get('webhooks')
  @Exige('crochets:gerer')
  async lister(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
    const x = contexteDe(req);
    const principal = `jeton:${x.principal.id}`;
    const d = lirePage(q, {}, this.config.curseurs, principal, 'listerCrochets:id');
    const r = await this.config.pool.query<{ id: string; url: string; types: string[]; etat: string; cree_le: Date }>(
      `SELECT id, url, types, etat, cree_le FROM crochets WHERE organisation_id = $1 AND supprime_le IS NULL
          AND ($2::uuid IS NULL OR id > $2::uuid) ORDER BY id LIMIT $3`,
      [x.principal.organisationId, d.position?.[0] ?? null, d.limite + 1],
    );
    return construirePage(
      r.rows,
      d,
      this.config.curseurs,
      principal,
      'listerCrochets:id',
      (l) => [l.id],
      (l) => ({
        id: l.id,
        url: l.url,
        types: l.types,
        etat: l.etat,
        creeLe: horodatage(l.cree_le),
      }),
    );
  }

  @Post('webhooks')
  @Exige('crochets:gerer')
  async creer(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const n = validerCorps('creerCrochet', corps) as { url: string; types: string[] };
    const xv = contexteDe(req);
    // E-14 et S2-3 : destination vérifiée AVANT d'ouvrir la transaction (aucune connexion n'attend le DNS).
    const destination = await verifierDestination(this.config.crochets, xv, xv.principal.organisationId, n.url);
    const r = await idempotent(this.config, req, 'creerCrochet', corps, async (c, x) => {
      const { crochet, secret } = await creerCrochet(c, x, this.config.crochets, {
        organisationId: x.principal.organisationId,
        destination,
        types: n.types,
      });
      return {
        statut: 201,
        reponse: {
          id: crochet.id,
          url: crochet.url,
          types: crochet.types,
          etat: crochet.etat,
          creeLe: horodatage(crochet.creeLe),
          secret,
        },
      };
    });
    return envoyer(rep, r, `/api/v1/webhooks/${(r.reponse as { id: string }).id}`);
  }

  /** API-04 : réponse 202 et tâche suivie ; l'exécuteur émet l'événement d'essai (crochets.ts). */
  @Post('webhooks/:crochetId/actions/essayer')
  @Exige('crochets:gerer')
  async essayer(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('crochetId') id: string,
    @Body() corps: unknown,
  ): Promise<unknown> {
    identifiant(id, 'WEBHOOK_NOT_FOUND');
    validerCorps('essayerCrochet', corps);
    const r = await idempotent(this.config, req, 'essayerCrochet', corps ?? null, async (c, x) => {
      const k = await c.query('SELECT 1 FROM crochets WHERE id = $1 AND organisation_id = $2 AND supprime_le IS NULL', [
        id,
        x.principal.organisationId,
      ]);
      if (k.rowCount !== 1) throw new ErreurMetier('WEBHOOK_NOT_FOUND', 404, 'crochet introuvable');
      const tacheId = await creerTache(c, x, {
        organisationId: x.principal.organisationId,
        type: 'crochet.essai',
        ressourceId: id,
      });
      return { statut: 202, reponse: { tacheId, etat: 'EN_FILE', ressourceId: id } };
    });
    return envoyer(rep, r, `/api/v1/jobs/${(r.reponse as { tacheId: string }).tacheId}`);
  }
}

/** Idempotence d'une écriture de la plateforme : portée (plateforme, compte, opération, clé). */
async function idempotentPlateforme<T>(
  config: ConfigApi,
  req: Requete,
  operation: string,
  corps: unknown,
  travail: (c: Client, x: Contexte & { plateforme: PrincipalPlateforme }) => Promise<{ statut: number; reponse: T }>,
): Promise<{ statut: number; reponse: T; rejoue: boolean }> {
  const x = contextePlateforme(req);
  return executerUneFois(
    config.pool,
    { organisation: 'plateforme', principal: `oidc:${x.plateforme.sujet}`, operation },
    req.headers['idempotency-key'] as string,
    { params: req.params, corps },
    (c) => travail(c, x),
  );
}

const ACTIONS_ORGANISATION = {
  suspendre: { action: 'organisation.suspendre', vers: 'SUSPENDUE' },
  reactiver: { action: 'organisation.reactiver', vers: 'ACTIVE' },
  supprimer: { action: 'organisation.supprimer', vers: 'SUPPRIMEE' },
} as const;

/** Exécutant des actions de plateforme sur une organisation (tâche 202, ADM-08). */
export const executantsOrganisation = Object.fromEntries(
  Object.values(ACTIONS_ORGANISATION).map(({ action, vers }) => [
    action,
    {
      // S4-3 : le droit du demandeur est relu à l'exécution, pas seulement à la demande.
      droitDemandeur: action,
      executer: async (c: Client, x: Contexte, t: Tache, p: Record<string, unknown>): Promise<void> => {
        const id = t.ressourceId ?? '';
        await changerEtatOrganisation(c, x, id, vers);
        // ADM-08 : les applications suivent, dans la même transaction (instances : reconcilierSuspensions).
        if (vers === 'SUSPENDUE')
          await suspendreApplications(c, x, id, typeof p['motif'] === 'string' ? p['motif'] : undefined);
        else if (vers === 'ACTIVE') await reactiverApplications(c, x, id);
      },
    },
  ]),
);

const ACTIONS_APPLICATION: Readonly<Record<string, ActionApplication>> = {
  demarrer: 'demarrer',
  arreter: 'arreter',
  redemarrer: 'redemarrer',
  activer: 'activer',
  desactiver: 'desactiver',
  supprimer: 'supprimer',
};

interface LigneApplication {
  id: string;
  organisation_id: string;
  nom: string;
  domaine: string;
  classe: string;
  etat: string;
  region: string | null;
  version_desiree: string | null;
}
const enApplication = (l: LigneApplication): Record<string, unknown> => ({
  id: l.id,
  organisationId: l.organisation_id,
  nom: l.nom,
  domaine: l.domaine,
  classe: l.classe,
  etat: l.etat,
  region: l.region ?? 'mere',
  ...(l.version_desiree !== null ? { versionDesiree: l.version_desiree } : {}),
});
const COLONNES_APPLICATION = `a.id, a.organisation_id, a.nom, a.domaine, a.classe, a.etat,
  a.manifeste #>> '{spec,region}' AS region,
  (SELECT d.numero::text FROM deploiements d WHERE d.application_id = a.id AND d.etat = 'ACTIF') AS version_desiree`;

/** APP-01, APP-02, APP-06 : applications d'une organisation ; toute écriture est une tâche suivie (API-04). */
@Controller('api/v1')
class ControleurApplications {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  private moteur(): Moteur {
    if (this.config.moteur === undefined)
      throw new ErreurMetier('DEPLOYMENT_ENGINE_NOT_CONFIGURED', 503, 'moteur de déploiement non configuré');
    return this.config.moteur;
  }

  @Get('applications')
  @Exige('applications:lire')
  async lister(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
    const x = contexteDe(req);
    const principal = `jeton:${x.principal.id}`;
    const d = lirePage(q, { organisationId: filtres.uuid() }, this.config.curseurs, principal, 'listerApplications:id');
    // Cloisonnement : on ne liste que sa propre organisation ; une autre est introuvable.
    if (d.filtre['organisationId'] !== undefined) memeOrganisation(x, String(d.filtre['organisationId']));
    const r = await this.config.pool.query<LigneApplication>(
      `SELECT ${COLONNES_APPLICATION} FROM applications a
        WHERE a.organisation_id = $1 AND ($2::uuid IS NULL OR a.id > $2::uuid) ORDER BY a.id LIMIT $3`,
      [x.principal.organisationId, d.position?.[0] ?? null, d.limite + 1],
    );
    return construirePage(
      r.rows,
      d,
      this.config.curseurs,
      principal,
      'listerApplications:id',
      (l) => [l.id],
      enApplication,
    );
  }

  @Get('applications/:applicationId')
  @Exige('applications:lire')
  async lire(@Req() req: Requete, @Param('applicationId') id: string): Promise<unknown> {
    const x = contexteDe(req);
    identifiant(id, 'APPLICATION_NOT_FOUND');
    const r = await this.config.pool.query<LigneApplication>(
      `SELECT ${COLONNES_APPLICATION} FROM applications a WHERE a.id = $1 AND a.organisation_id = $2`,
      [id, x.principal.organisationId],
    );
    const l = r.rows[0];
    if (l === undefined) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
    return enApplication(l);
  }

  /** APP-01 : le manifeste est validé et le nom réservé avant la mise en file (409 et 422 synchrones). */
  @Post('applications')
  @Exige('applications:ecrire')
  async creer(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const n = validerCorps('creerApplication', corps) as {
      organisationId: string;
      manifeste: unknown;
      horsConnexion?: unknown;
    };
    memeOrganisation(contexteDe(req), n.organisationId);
    const m = this.moteur();
    const r = await idempotent(this.config, req, 'creerApplication', corps, async (c, x) => {
      const o = await c.query<{ quotas: Partial<Record<keyof Moteur['quotas'], unknown>> }>(
        'SELECT quotas FROM organisations WHERE id = $1 AND supprime_le IS NULL',
        [n.organisationId],
      );
      // Quotas de l'organisation quand ils sont posés ; sinon ceux de la configuration du moteur.
      const q = o.rows[0]?.quotas ?? {};
      const quotas = {
        memoireOctets: typeof q.memoireOctets === 'number' ? q.memoireOctets : m.quotas.memoireOctets,
        processeurMillicoeurs:
          typeof q.processeurMillicoeurs === 'number' ? q.processeurMillicoeurs : m.quotas.processeurMillicoeurs,
        disqueOctets: typeof q.disqueOctets === 'number' ? q.disqueOctets : m.quotas.disqueOctets,
      };
      // Choix « hors connexion » explicite : il prime sur le bloc `offline` écrit dans le manifeste.
      const manifeste =
        n.horsConnexion === undefined
          ? n.manifeste
          : manifesteAvecChoix(n.manifeste, n.horsConnexion, { quotas, registreInterne: m.registreInterne });
      const d = await demanderCreation(c, x, { ...m, quotas }, n.organisationId, manifeste);
      return { statut: 202, reponse: { tacheId: d.tacheId, etat: 'EN_FILE', ressourceId: d.applicationId } };
    });
    return envoyer(rep, r, `/api/v1/jobs/${(r.reponse as { tacheId: string }).tacheId}`);
  }

  /** APP-02, APP-06 : action de cycle de vie ou mise à jour ; la machine et la saisie du nom sont jugées avant la file. */
  @Post('applications/:applicationId/actions/:evenement')
  @Exige('applications:ecrire')
  async agir(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('applicationId') id: string,
    @Param('evenement') evenement: string,
    @Body() corps: unknown,
  ): Promise<unknown> {
    identifiant(id, 'APPLICATION_NOT_FOUND');
    const n = (validerCorps('agirSurApplication', corps) ?? {}) as {
      confirmationNom?: string;
      source?: unknown;
      migration?: { id: string; compatiblePrecedente: boolean };
      horsConnexion?: unknown;
    };
    const m = this.moteur();
    const r = await idempotent(this.config, req, 'agirSurApplication', corps ?? null, async (c, x) => {
      // Cloisonnement : l'application d'une autre organisation est introuvable.
      const a = await c.query('SELECT 1 FROM applications WHERE id = $1 AND organisation_id = $2', [
        id,
        x.principal.organisationId,
      ]);
      if (a.rowCount !== 1) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
      let tacheId: string;
      if (evenement === 'mettre_a_jour') {
        if (n.source === undefined)
          throw new ErreurMetier('VALIDATION_FAILED', 400, 'mettre_a_jour : `source` (image par empreinte) requise');
        if (n.horsConnexion !== undefined)
          await appliquerChoixApplication(c, x, m, x.principal.organisationId, id, n.horsConnexion);
        ({ tacheId } = await demanderMiseAJour(c, x, m, id, {
          source: n.source,
          ...(n.migration !== undefined ? { migration: n.migration } : {}),
        }));
      } else {
        const action = Object.hasOwn(ACTIONS_APPLICATION, evenement) ? ACTIONS_APPLICATION[evenement] : undefined;
        if (action === undefined)
          throw new ErreurMetier(
            'ACTION_NOT_DELIVERED',
            501,
            `l'action « ${evenement.slice(0, 40)} » n'est pas livrée`,
          );
        ({ tacheId } = await demanderAction(c, x, id, action, n.confirmationNom));
      }
      return { statut: 202, reponse: { tacheId, etat: 'EN_FILE', ressourceId: id } };
    });
    return envoyer(rep, r, `/api/v1/jobs/${(r.reponse as { tacheId: string }).tacheId}`);
  }
}

@Controller('api/v1')
class ControleurPlateforme {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  @Get('extensions')
  @Plateforme('extension.lire')
  async listerExtensions(): Promise<unknown> {
    const x = await listerExtensions(this.config.pool);
    return {
      elements: x.map((e) => ({
        id: e.id,
        nom: e.nom,
        etat: e.etat,
        creeLe: horodatage(e.creeLe),
        voisines: e.voisines,
      })),
      suivant: null,
    };
  }

  @Post('extensions')
  @Plateforme('extension.gerer')
  async creerExtension(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const n = validerCorps('creerExtension', corps) as { nom: string };
    // PKI-06 : la chaîne publiée est lue à chaque appel (une chaîne illisible refuse, elle ne passe jamais pour vide).
    const chaine = this.config.chainePubliee === undefined ? [] : lireChainePem(this.config.chainePubliee);
    const r = await idempotentPlateforme(this.config, req, 'creerExtension', corps, async (c, x) => {
      const e = await creerExtensionSousContrainte(c, x, n.nom, x.plateforme.utilisateurId, chaine);
      return {
        statut: 201,
        reponse: { id: e.id, nom: e.nom, etat: e.etat, creeLe: horodatage(e.creeLe), voisines: e.voisines },
      };
    });
    return envoyer(rep, r, `/api/v1/extensions/${(r.reponse as { id: string }).id}`);
  }

  /** DNS-01 (D34) : charge la liste signée des extensions, seule autorisation de créer une extension. */
  @Post('extensions/configuration')
  @Plateforme('extension.gerer')
  async chargerListeExtensions(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const n = validerCorps('chargerListeExtensions', corps) as { contenu: string; signature: string };
    const cles = this.config.clesConfiguration;
    if (cles === undefined || cles.length === 0)
      throw new ErreurMetier('CONFIG_KEYS_MISSING', 503, 'aucune clé de confiance configurée pour la liste signée');
    const r = await idempotentPlateforme(this.config, req, 'chargerListeExtensions', corps, async (c, x) => {
      const l = await chargerListeExtensions(c, x, {
        contenu: Buffer.from(n.contenu, 'base64'),
        signature: n.signature,
        cles,
      });
      return { statut: 200, reponse: { empreinte: l.empreinte, extensions: l.extensions } };
    });
    return envoyer(rep, r);
  }

  @Get('organizations')
  @Plateforme('organisation.lire')
  async listerOrganisations(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
    const x = contextePlateforme(req);
    const principal = `oidc:${x.plateforme.sujet}`;
    const d = lirePage(
      q,
      { etat: filtres.parmi('ACTIVE', 'SUSPENDUE', 'SUPPRIMEE') },
      this.config.curseurs,
      principal,
      'listerOrganisations:id',
    );
    const r = await this.config.pool.query<{
      id: string;
      nom: string;
      identifiant: string;
      etat: string;
      cree_le: Date;
    }>(
      `SELECT id, nom, identifiant, etat, cree_le FROM organisations
        WHERE ($1::uuid IS NULL OR id > $1::uuid) AND ($2::text IS NULL OR etat = $2) ORDER BY id LIMIT $3`,
      [d.position?.[0] ?? null, d.filtre['etat'] ?? null, d.limite + 1],
    );
    return construirePage(
      r.rows,
      d,
      this.config.curseurs,
      principal,
      'listerOrganisations:id',
      (l) => [l.id],
      (l) => ({
        id: l.id,
        nom: l.nom,
        identifiant: l.identifiant,
        etat: l.etat,
        creeLe: horodatage(l.cree_le),
      }),
    );
  }

  @Post('organizations')
  @Plateforme('organisation.creer')
  async creerOrganisation(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const n = validerCorps('creerOrganisation', corps) as { nom: string; identifiant: string };
    const r = await idempotentPlateforme(this.config, req, 'creerOrganisation', corps, async (c, x) => {
      const id = await creerOrganisation(c, x, n.identifiant, n.nom);
      const o = (await c.query<{ cree_le: Date }>('SELECT cree_le FROM organisations WHERE id = $1', [id])).rows[0];
      return {
        statut: 201,
        reponse: {
          id,
          nom: n.nom,
          identifiant: n.identifiant,
          etat: 'ACTIVE',
          creeLe: horodatage(o?.cree_le ?? new Date()),
        },
      };
    });
    return envoyer(rep, r, `/api/v1/organizations/${(r.reponse as { id: string }).id}`);
  }
}

/**
 * ADM-08 : suspendre, réactiver, supprimer une organisation — 202 et tâche (API-04). Le droit dépend de
 * l'action : la garde est appliquée ici, par action, avec la même évaluation que la garde générale.
 */
@Controller('api/v1')
class ControleurActionsOrganisation {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  @Post('organizations/:organisationId/actions/suspendre')
  @Plateforme('organisation.suspendre')
  suspendre(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('organisationId') id: string,
    @Body() corps: unknown,
  ): Promise<unknown> {
    return this.agir(req, rep, id, corps, 'suspendre');
  }

  @Post('organizations/:organisationId/actions/reactiver')
  @Plateforme('organisation.reactiver')
  reactiver(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('organisationId') id: string,
    @Body() corps: unknown,
  ): Promise<unknown> {
    return this.agir(req, rep, id, corps, 'reactiver');
  }

  @Post('organizations/:organisationId/actions/supprimer')
  @Plateforme('organisation.supprimer')
  supprimer(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('organisationId') id: string,
    @Body() corps: unknown,
  ): Promise<unknown> {
    return this.agir(req, rep, id, corps, 'supprimer');
  }

  private async agir(
    req: Requete,
    rep: FastifyReply,
    id: string,
    corps: unknown,
    nom: keyof typeof ACTIONS_ORGANISATION,
  ): Promise<unknown> {
    identifiant(id, 'ORGANIZATION_NOT_FOUND');
    const { motif } = validerCorps('agirSurOrganisation', corps) as { motif?: string };
    const r = await idempotentPlateforme(this.config, req, `agirSurOrganisation:${nom}`, corps, async (c, x) => {
      const o = await c.query('SELECT 1 FROM organisations WHERE id = $1 AND supprime_le IS NULL', [id]);
      if (o.rowCount !== 1) throw new ErreurMetier('ORGANIZATION_NOT_FOUND', 404, 'organisation introuvable');
      // ADM-06 : la demande est attribuée à son auteur humain, avec son motif ; l'exécutant agit en son nom.
      const tacheId = await creerTache(c, x, {
        organisationId: null,
        type: ACTIONS_ORGANISATION[nom].action,
        ressourceId: id,
        parametres: { demandeur: x.auteur, correlation: x.correlation, ...(motif !== undefined ? { motif } : {}) },
      });
      await auditer(c, {
        auteur: x.auteur,
        action: `organisation.demande_${nom}`,
        ressource: `organisation/${id}`,
        apres: { tache: tacheId, ...(motif !== undefined ? { motif } : {}) },
        ...(x.adresse ? { adresse: x.adresse } : {}),
      });
      return { statut: 202, reponse: { tacheId, etat: 'EN_FILE', ressourceId: id } };
    });
    return envoyer(rep, r, `/api/v1/jobs/${(r.reponse as { tacheId: string }).tacheId}`);
  }
}

/**
 * ADM-06 : journal d'audit chaîné — consultation paginée (rang croissant) et export complet, vérifiable hors
 * ligne : chaque ligne porte son contenu scellé et les empreintes, empreinte = SHA-256(précédente ‖ contenu).
 * E-32 « Partiel » : un opérateur ne voit pas les entrées dont l'auteur est un super-administrateur.
 */
@Controller('api/v1')
class ControleurAudit {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  /** Auteurs exclus pour la condition hors_super_admin : les comptes tenant le rôle super_administrateur. */
  private async exclus(x: { plateforme: PrincipalPlateforme }): Promise<string[]> {
    if (!x.plateforme.conditions.includes('hors_super_admin')) return [];
    const r = await this.config.pool.query<{ s: string }>(
      `SELECT 'oidc:' || u.sujet_oidc AS s FROM utilisateurs u JOIN appartenances a ON a.utilisateur_id = u.id
        WHERE a.role = 'super_administrateur' AND a.organisation_id IS NULL`,
    );
    return r.rows.map((l) => l.s);
  }

  @Get('audit')
  @Plateforme('audit.lire', ['hors_super_admin'])
  async consulter(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
    const x = contextePlateforme(req);
    const principal = `oidc:${x.plateforme.sujet}`;
    const d = lirePage(q, { depuis: filtres.horodatage() }, this.config.curseurs, principal, 'consulterAudit:rang');
    const exclus = await this.exclus(x);
    const r = await this.config.pool.query<{
      rang: string;
      id: string;
      auteur: string;
      action: string;
      ressource: string;
      adresse: string | null;
      date: Date;
      empreinte: Buffer;
      empreinte_precedente: Buffer;
    }>(
      `SELECT rang, id, auteur, action, ressource, host(adresse) AS adresse, date, empreinte, empreinte_precedente
         FROM journal_audit
        WHERE rang IS NOT NULL AND ($1::bigint IS NULL OR rang > $1::bigint)
          AND ($2::timestamptz IS NULL OR date >= $2::timestamptz)
          AND NOT EXISTS (SELECT 1 FROM unnest($3::text[]) e WHERE auteur = e OR auteur LIKE e || ' (%')
        ORDER BY rang LIMIT $4`,
      [d.position?.[0] ?? null, d.filtre['depuis'] ?? null, exclus, d.limite + 1],
    );
    return construirePage(
      r.rows,
      d,
      this.config.curseurs,
      principal,
      'consulterAudit:rang',
      (l) => [l.rang],
      (l) => ({
        id: l.id,
        auteur: l.auteur,
        action: l.action,
        ressource: l.ressource,
        ...(l.adresse !== null ? { adresse: l.adresse } : {}),
        date: horodatage(l.date),
        empreinte: l.empreinte.toString('hex'),
        empreintePrecedente: l.empreinte_precedente.toString('hex'),
      }),
    );
  }

  /** Export intégral au format NDJSON (une entrée scellée par ligne) ; l'export est lui-même audité. */
  @Get('audit/export')
  @Plateforme('audit.exporter')
  async exporter(@Req() req: Requete, @Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
    const x = contextePlateforme(req);
    const r = await this.config.pool.query<{
      rang: string;
      contenu_scelle: string;
      empreinte: Buffer;
      empreinte_precedente: Buffer;
    }>(
      'SELECT rang, contenu_scelle, empreinte, empreinte_precedente FROM journal_audit WHERE rang IS NOT NULL ORDER BY rang',
    );
    await transaction(this.config.pool, (c) =>
      auditer(c, {
        auteur: x.auteur,
        action: 'audit.exporter',
        ressource: 'journal_audit',
        apres: { entrees: r.rows.length },
        ...(x.adresse ? { adresse: x.adresse } : {}),
      }),
    );
    void rep.header('content-type', 'application/x-ndjson; charset=utf-8');
    void rep.header('content-disposition', 'attachment; filename="journal-audit.ndjson"');
    return r.rows
      .map((l) =>
        JSON.stringify({
          rang: Number(l.rang),
          contenu: l.contenu_scelle,
          empreintePrecedente: l.empreinte_precedente.toString('hex'),
          empreinte: l.empreinte.toString('hex'),
        }),
      )
      .join('\n');
  }
}

/** SEC-07 : activation du compte de secours (Keycloak peut être indisponible). */
@Controller('api/v1')
class ControleurSecours {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  @Post('secours/activation')
  @Publique(POLITIQUES.secours)
  async activer(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const n = validerCorps('activerSecours', corps) as { parts: string[] };
    const r = await executerUneFois(
      this.config.pool,
      { organisation: 'plateforme', principal: `secours-ip:${cleAdresse(req.ip)}`, operation: 'activerSecours' },
      req.headers['idempotency-key'] as string,
      corps,
      async () => {
        const s = await activer(this.config.pool, n.parts, req.ip, (m) => {
          this.config.journal?.('alerte', m, { adresse: req.ip });
        });
        return { statut: 201, reponse: { jeton: s.jeton, expireLe: horodatage(s.expireLe) } };
      },
    );
    return envoyer(rep, r);
  }
}

/** ADM-05 : connexion du panneau (code + PKCE, Keycloak), sessions par témoin, liste, révocation, déconnexion. */
@Controller('api/v1')
class ControleurConnexion {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  private connexion(): ConfigConnexion {
    if (this.config.connexion === undefined) throw new ErreurMetier('NOT_FOUND', 404, 'connexion du panneau inactive');
    return this.config.connexion;
  }

  /**
   * Connexion du portail des clients (D32) quand la requête arrive sur l'hôte du portail, ou quand `?realm=locataires`
   * la demande ; sinon connexion du panneau (comportement d'avant). Le realm est enregistré avec l'état (usage unique).
   */
  private realmDemande(req: Requete, q: Record<string, unknown>): 'plateforme' | 'locataires' {
    const l = this.config.connexionLocataires;
    if (l === undefined) {
      if (q['realm'] === 'locataires') throw new ErreurMetier('NOT_FOUND', 404, 'portail des clients inactif');
      return 'plateforme';
    }
    const hote = (req.headers.host ?? '').toLowerCase();
    return q['realm'] === 'locataires' || hote === new URL(l.origine).host.toLowerCase() ? 'locataires' : 'plateforme';
  }

  @Get('connexion')
  @Publique(POLITIQUES.anonyme)
  async debuter(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Query() q: Record<string, unknown>,
  ): Promise<void> {
    const realm = this.realmDemande(req, q);
    const c = realm === 'locataires' ? (this.config.connexionLocataires as ConfigConnexion) : this.connexion();
    const d = await debuterConnexion(this.config.pool, c, realm);
    void rep.code(302).header('location', d.adresse).header('set-cookie', temoinConnexion(d.temoin));
    void rep.header('cache-control', 'no-store');
  }

  @Get('connexion/retour')
  @Publique(POLITIQUES.anonyme)
  async retour(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Query() q: Record<string, unknown>,
  ): Promise<void> {
    if (this.config.connexion === undefined && this.config.connexionLocataires === undefined) this.connexion();
    const oidc = this.config.oidc;
    if (oidc === undefined) throw new ErreurMetier('UNAUTHENTICATED', 401, 'aucun fournisseur d’identité configuré');
    // AUT-15 : avant de consommer le code (à usage unique), l'horloge doit être fiable ; la session s'ouvre à cet instant.
    const maintenant = maintenantSur(this.config, 'ouverture d’une session du panneau');
    const texte = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
    const {
      jeton: jetonAcces,
      realm,
      config: c,
    } = await consommerRetourDeRealm(
      this.config.pool,
      (r) => (r === 'plateforme' ? this.config.connexion : this.config.connexionLocataires),
      texte(q['code']),
      texte(q['state']),
      lireTemoin(req.headers.cookie, TEMOIN_CONNEXION),
    );
    // Le jeton reçu est validé comme tout jeton Bearer (E-31 : signature, client, acr, audience, durée).
    const j = await oidc.verifier(jetonAcces);
    const agent = req.headers['user-agent'];
    if (realm === 'locataires') {
      if (j.realm !== 'locataires' || oidc.emetteurs.find((e) => e.issuer === c.issuer)?.realm !== 'locataires')
        throw new ErreurMetier('FORBIDDEN', 403, 'réservé aux comptes des clients');
      await this.ouvrirSessionClient(req, rep, c, j.sujet, agent, maintenant);
      return;
    }
    if (j.realm !== 'plateforme' || oidc.emetteurs.find((e) => e.issuer === c.issuer)?.realm !== 'plateforme')
      throw new ErreurMetier('FORBIDDEN', 403, 'réservé aux comptes de la plateforme');
    const l = await compteActif(this.config.pool, j.sujet);
    if (!l) throw new ErreurMetier('ACCOUNT_NOT_PROVISIONED', 403, 'compte de la plateforme inconnu ou suspendu');
    const temoin = await ouvrirSession(this.config.pool, l.id, j.sujet, req.ip, agent, maintenant);
    void rep
      .code(302)
      .header('location', `${c.origine}/`)
      .header('cache-control', 'no-store')
      .header('set-cookie', [temoinSession(temoin), effacerTemoin(TEMOIN_CONNEXION)]);
  }

  /**
   * D32 : première connexion d'un client = compte, organisation, propriétaire, quotas minimaux (une transaction idempotente) ;
   * connexions suivantes = la même organisation, rien n'est recréé. Un refus d'abus ou une suspension renvoie le navigateur au
   * portail avec un code d'erreur du catalogue (aucune session n'est ouverte).
   */
  private async ouvrirSessionClient(
    req: Requete,
    rep: FastifyReply,
    c: ConfigConnexion,
    sujet: string,
    agent: string | undefined,
    maintenant: Date,
  ): Promise<void> {
    const refuser = (code: string): void => {
      void rep
        .code(302)
        .header('location', `${c.origine}/?erreur=${code}`)
        .header('cache-control', 'no-store')
        .header('set-cookie', effacerTemoin(TEMOIN_CONNEXION));
    };
    let r;
    try {
      r = await inscrireOuRetrouver(this.config.pool, serviceReglages(this.config.pool), {
        sujet,
        adresse: req.ip,
        correlation: req.souverain?.correlation ?? correlationDe(req.headers),
      });
    } catch (e) {
      if (
        e instanceof ErreurMetier &&
        ['SIGNUP_RATE_LIMITED', 'SIGNUP_CAPACITY_REACHED', 'ACCOUNT_SUSPENDED'].includes(e.code)
      ) {
        refuser(e.code);
        return;
      }
      throw e;
    }
    if (r.etatOrganisation !== 'ACTIVE') {
      refuser('ORGANIZATION_SUSPENDED');
      return;
    }
    const temoin = await ouvrirSession(
      this.config.pool,
      r.utilisateurId,
      sujet,
      req.ip,
      agent,
      maintenant,
      'locataires',
    );
    void rep
      .code(302)
      .header('location', `${c.origine}/`)
      .header('cache-control', 'no-store')
      .header('set-cookie', [temoinSession(temoin, 'locataires'), effacerTemoin(TEMOIN_CONNEXION)]);
  }

  @Get('sessions')
  @Plateforme('session.gerer', [], true)
  async lister(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
    const x = contextePlateforme(req);
    const principal = `oidc:${x.plateforme.sujet}`;
    const d = lirePage(q, {}, this.config.curseurs, principal, 'listerSessions:id');
    const maintenant = maintenantSur(this.config, 'liste des sessions du panneau');
    const apres = d.position?.[0];
    const l = await listerSessions(
      this.config.pool,
      x.plateforme.utilisateurId,
      maintenant,
      typeof apres === 'string' ? apres : undefined,
      d.limite + 1,
    );
    return construirePage(
      l,
      d,
      this.config.curseurs,
      principal,
      'listerSessions:id',
      (s) => [s.id],
      (s) => ({
        id: s.id,
        creeLe: horodatage(s.creeLe),
        derniereActivite: horodatage(s.derniereActivite),
        expireMax: horodatage(s.expireMax),
        adresse: s.adresse,
        agent: s.agent,
        courante: s.id === x.plateforme.session,
      }),
    );
  }

  @Post('sessions/:sessionId/actions/revoquer')
  @HttpCode(204)
  @Plateforme('session.gerer', [], true)
  async revoquer(@Req() req: Requete, @Param('sessionId') id: string): Promise<void> {
    const x = contextePlateforme(req);
    await revoquerSession(this.config.pool, x.plateforme.utilisateurId, identifiant(id), x.auteur, req.ip);
  }

  /** ADM-05 : sessions d'un autre compte (super-administrateur, portée globale). */
  @Get('utilisateurs/:utilisateurId/sessions')
  @Plateforme('session.administrer')
  async listerAutrui(
    @Req() req: Requete,
    @Param('utilisateurId') utilisateurId: string,
    @Query() q: Record<string, unknown>,
  ): Promise<unknown> {
    const x = contextePlateforme(req);
    const cible = identifiant(utilisateurId);
    const principal = `oidc:${x.plateforme.sujet}`;
    const tri = `listerSessionsUtilisateur:${cible}`;
    const d = lirePage(q, {}, this.config.curseurs, principal, tri);
    const maintenant = maintenantSur(this.config, 'liste des sessions d’un compte');
    const apres = d.position?.[0];
    const l = await listerSessions(
      this.config.pool,
      cible,
      maintenant,
      typeof apres === 'string' ? apres : undefined,
      d.limite + 1,
    );
    return construirePage(
      l,
      d,
      this.config.curseurs,
      principal,
      tri,
      (s) => [s.id],
      (s) => ({
        id: s.id,
        creeLe: horodatage(s.creeLe),
        derniereActivite: horodatage(s.derniereActivite),
        expireMax: horodatage(s.expireMax),
        adresse: s.adresse,
        agent: s.agent,
        courante: s.id === x.plateforme.session,
      }),
    );
  }

  @Post('utilisateurs/:utilisateurId/sessions/:sessionId/actions/revoquer')
  @HttpCode(204)
  @Plateforme('session.administrer')
  async revoquerAutrui(
    @Req() req: Requete,
    @Param('utilisateurId') utilisateurId: string,
    @Param('sessionId') id: string,
  ): Promise<void> {
    const x = contextePlateforme(req);
    await revoquerSession(this.config.pool, identifiant(utilisateurId), identifiant(id), x.auteur, req.ip);
  }

  @Post('deconnexion')
  @Plateforme('session.gerer', [], true)
  async deconnecter(@Req() req: Requete, @Res({ passthrough: true }) rep: FastifyReply): Promise<unknown> {
    const x = contextePlateforme(req);
    const c = this.connexion();
    if (x.plateforme.session !== undefined)
      await revoquerSession(this.config.pool, x.plateforme.utilisateurId, x.plateforme.session, x.auteur, req.ip);
    void rep.code(200).header('set-cookie', effacerTemoin(TEMOIN_SESSION)).header('cache-control', 'no-store');
    const q = new URLSearchParams({ client_id: c.client, post_logout_redirect_uri: `${c.origine}/` });
    return { finSession: `${c.issuer}/protocol/openid-connect/logout?${q.toString()}` };
  }
}

/** Exécutant de la tâche « crochet.essai » : nouvelle version du crochet, événement remis à lui seul. */
export const executantEssaiCrochet = {
  executer: async (c: Client, x: Contexte, t: Tache): Promise<void> => {
    const u = await c.query<{ version: string; organisation_id: string }>(
      "UPDATE crochets SET version = version + 1 WHERE id = $1 AND etat = 'ACTIF' AND supprime_le IS NULL RETURNING version, organisation_id",
      [t.ressourceId],
    );
    const l = u.rows[0];
    if (!l) throw new ErreurMetier('WEBHOOK_NOT_FOUND', 404, 'crochet introuvable ou désactivé');
    await enregistrerEvenement(c, {
      agregatType: 'crochet',
      agregatId: t.ressourceId ?? '',
      version: Number(l.version),
      type: 'crochet.essai',
      donnees: { tacheId: t.id },
      correlation: x.correlation,
      organisationId: l.organisation_id,
    });
  },
};

export interface Serveur {
  readonly app: NestFastifyApplication;
  readonly relais?: RelaisTempsReel;
  fermer(): Promise<void>;
}

/**
 * T3-03 (BAK-02, BAK-04) : sauvegardes d'une application — lister, restaurer, télécharger CHIFFRÉ, demander la
 * suppression selon la rétention. Routes mixtes : le jeton d'API d'une organisation (portées `sauvegardes:*`, jamais
 * plus que le rôle de son créateur) OU un compte de la plateforme (droits `sauvegarde.restaurer` et
 * `sauvegarde.telecharger` de la table, ADM-01). Une organisation ne voit que ses applications : celle d'une autre est
 * introuvable (404). La condition « approbation distincte » du téléchargement par un opérateur n'est PAS gérée : refusée
 * (403 APPROVAL_REQUIRED). Les accès sont audités par le moteur (`sauvegarde.restaurer`, `sauvegarde.telecharger`).
 */
@Controller('api/v1')
class ControleurSauvegardes {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  private moteur(): MoteurSauvegardes {
    if (this.config.sauvegardes === undefined)
      throw new ErreurMetier('BACKUP_SERVICE_NOT_CONFIGURED', 503, 'service de sauvegarde non configuré');
    return this.config.sauvegardes;
  }

  /** Application visée : celle de l'organisation du jeton ; un compte de la plateforme voit toutes les applications. */
  private async application(req: Requete, id: string): Promise<string> {
    identifiant(id, 'APPLICATION_NOT_FOUND');
    const organisation = req.souverain?.plateforme === undefined ? contexteDe(req).principal.organisationId : null;
    const r = await this.config.pool.query(
      'SELECT 1 FROM applications WHERE id = $1 AND ($2::uuid IS NULL OR organisation_id = $2::uuid)',
      [id, organisation],
    );
    if (r.rowCount !== 1) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
    return id;
  }

  /** La sauvegarde doit appartenir à CETTE application (une sauvegarde d'une autre organisation est introuvable). */
  private async sauvegarde(applicationId: string, id: string): Promise<string> {
    identifiant(id, 'BACKUP_NOT_FOUND');
    const r = await this.config.pool.query('SELECT 1 FROM sauvegardes WHERE id = $1 AND application_id = $2', [
      id,
      applicationId,
    ]);
    if (r.rowCount !== 1) throw new ErreurMetier('BACKUP_NOT_FOUND', 404, 'sauvegarde introuvable');
    return id;
  }

  private ecrire<T>(
    req: Requete,
    operation: string,
    corps: unknown,
    travail: (auteur: string, c: Client, adresse: string | undefined) => Promise<{ statut: number; reponse: T }>,
  ): Promise<{ statut: number; reponse: T; rejoue: boolean }> {
    return req.souverain?.plateforme !== undefined
      ? idempotentPlateforme(this.config, req, operation, corps, (c, x) => travail(x.auteur, c, x.adresse))
      : idempotent(this.config, req, operation, corps, (c, x) => travail(x.auteur, c, x.adresse));
  }

  /**
   * BAK-06 (TST-22) : ENREGISTRE le résultat d'un exercice de perte de site (fait sur machines vierges, hors de l'API) :
   * site, début, fin, objectif RTO et référence de la preuve signée, tous FOURNIS (aucune valeur par défaut). Compte de la
   * plateforme de portée GLOBALE seulement (le droit `sauvegarde.restaurer` d'un propriétaire est limité à son organisation).
   */
  @Post('exercices/perte-de-site')
  @Plateforme('sauvegarde.restaurer')
  async enregistrerPerteDeSite(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const n = validerCorps('enregistrerExercicePerteDeSite', corps) as {
      site: string;
      debut: string;
      fin: string;
      rtoSecondes: number;
      preuve: string;
      reussi: boolean;
    };
    const m = this.moteur();
    const r = await this.ecrire(req, 'enregistrerExercicePerteDeSite', corps, async (auteur) => ({
      statut: 200,
      reponse: await enregistrerExercicePerteDeSite(m, {
        site: n.site,
        debut: new Date(n.debut),
        fin: new Date(n.fin),
        rtoSecondes: n.rtoSecondes,
        preuve: n.preuve,
        reussi: n.reussi,
        auteur,
      }),
    }));
    return envoyer(rep, r);
  }

  @Get('applications/:applicationId/backups')
  @Exige('sauvegardes:restaurer')
  @Plateforme('sauvegarde.restaurer')
  async lister(
    @Req() req: Requete,
    @Param('applicationId') id: string,
    @Query() q: Record<string, unknown>,
  ): Promise<unknown> {
    const application = await this.application(req, id);
    this.moteur();
    const sujetPlateforme = req.souverain?.plateforme?.sujet;
    const principal =
      sujetPlateforme !== undefined ? `oidc:${sujetPlateforme}` : `jeton:${contexteDe(req).principal.id}`;
    const tri = `listerSauvegardes:${application}:-id`;
    const d = lirePage(q, {}, this.config.curseurs, principal, tri);
    const r = await this.config.pool.query<{
      id: string;
      declencheur: string;
      reference: boolean;
      etat: string;
      erreur_code: string | null;
      debut: Date;
      fin: Date | null;
      retention_jusqu_a: Date | null;
      validee: boolean;
      elements: { nom: string; nature: string; taille: number; sha: string }[];
    }>(
      `SELECT s.id, s.declencheur, s.reference, s.etat, s.erreur_code, s.debut, s.fin, s.retention_jusqu_a,
              EXISTS (SELECT 1 FROM exercices_restauration x WHERE x.sauvegarde_id = s.id AND x.etat = 'REUSSI') AS validee,
              coalesce((SELECT json_agg(json_build_object('nom', e.nom, 'nature', e.nature,
                                                          'taille', e.taille_chiffree, 'sha', e.sha256_chiffre) ORDER BY e.nom)
                          FROM elements_sauvegarde e WHERE e.sauvegarde_id = s.id), '[]'::json) AS elements
         FROM sauvegardes s
        WHERE s.application_id = $1 AND ($2::uuid IS NULL OR s.id < $2::uuid)
        ORDER BY s.id DESC LIMIT $3`,
      [application, d.position?.[0] ?? null, d.limite + 1],
    );
    return construirePage(
      r.rows,
      d,
      this.config.curseurs,
      principal,
      tri,
      (l) => [l.id],
      (l) => ({
        id: l.id,
        declencheur: l.declencheur,
        reference: l.reference,
        etat: l.etat,
        ...(l.erreur_code !== null ? { erreur: l.erreur_code } : {}),
        debut: horodatage(l.debut),
        ...(l.fin !== null ? { fin: horodatage(l.fin) } : {}),
        ...(l.retention_jusqu_a !== null ? { retentionJusquA: horodatage(l.retention_jusqu_a) } : {}),
        // BAK-06 : « validée » = restaurée avec succès par un exercice (même règle que `sauvegardeValidee`).
        validee: l.validee,
        elements: l.elements.map((e) => ({
          nom: e.nom,
          nature: e.nature,
          tailleChiffree: e.taille,
          sha256Chiffre: e.sha,
        })),
      }),
    );
  }

  @Post('applications/:applicationId/backups/:sauvegardeId/actions/restaurer')
  @Exige('sauvegardes:restaurer')
  @Plateforme('sauvegarde.restaurer')
  async restaurer(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('applicationId') id: string,
    @Param('sauvegardeId') sauvegardeId: string,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const n = validerCorps('restaurerSauvegarde', corps) as {
      application?: true;
      elements?: string[];
      cible: { lieu: 'origine' } | { lieu: 'isole'; espace: string };
    };
    const application = await this.application(req, id);
    const sauvegarde = await this.sauvegarde(application, sauvegardeId);
    const m = this.moteur();
    if (n.application === true) {
      // BAK-03 : application complète (tous les éléments, dans l'ordre, puis contrôle de chacun).
      if (n.elements !== undefined)
        throw new ErreurMetier('VALIDATION_FAILED', 422, '« application » et « elements » s’excluent');
      const r = await this.ecrire(req, 'restaurerSauvegarde', corps, async (auteur) => {
        const source = await m.sources.pour(`application:${application}`);
        if (source === undefined || !('verifier' in source))
          throw new ErreurMetier(
            'BACKUP_SOURCE_NOT_VERIFIABLE',
            422,
            'la restauration d’application complète exige une source contrôlable',
          );
        const rapport = await restaurerApplication(m, source as SourceVerifiable, {
          applicationId: application,
          sauvegardeId: sauvegarde,
          cible: n.cible,
          auteur,
        });
        return {
          statut: 200,
          reponse: {
            restaures: rapport.restaures,
            ignores: rapport.ignores,
            conforme: rapport.conforme,
            verifications: rapport.verifications,
          },
        };
      });
      return envoyer(rep, r);
    }
    const r = await this.ecrire(req, 'restaurerSauvegarde', corps, async (auteur) => ({
      statut: 200,
      reponse: await restaurer(m, {
        sauvegardeId: sauvegarde,
        ...(n.elements !== undefined ? { elements: n.elements } : {}),
        cible: n.cible,
        auteur,
      }),
    }));
    return envoyer(rep, r);
  }

  @Post('applications/:applicationId/backups/:sauvegardeId/actions/supprimer')
  @Exige('sauvegardes:restaurer')
  @Plateforme('sauvegarde.restaurer')
  async supprimer(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('applicationId') id: string,
    @Param('sauvegardeId') sauvegardeId: string,
    @Body() corps: unknown,
  ): Promise<unknown> {
    validerCorps('supprimerSauvegarde', corps ?? {});
    const application = await this.application(req, id);
    const sauvegarde = await this.sauvegarde(application, sauvegardeId);
    const m = this.moteur();
    const r = await this.ecrire(req, 'supprimerSauvegarde', corps ?? {}, async (auteur, c, adresse) => {
      await supprimerSelonRetention(m, sauvegarde);
      await auditer(c, {
        auteur,
        action: 'sauvegarde.supprimer',
        ressource: `sauvegarde/${sauvegarde}`,
        apres: { etat: 'EXPIREE' },
        ...(adresse ? { adresse } : {}),
      });
      return { statut: 200, reponse: { id: sauvegarde, etat: 'EXPIREE' } };
    });
    return envoyer(rep, r);
  }

  /** BAK-04 : l'élément est remis CHIFFRÉ, tel que déposé ; sa somme est contrôlée avant remise par le moteur. */
  @Get('applications/:applicationId/backups/:sauvegardeId/elements/:element/download')
  @Exige('sauvegardes:telecharger')
  @Plateforme('sauvegarde.telecharger')
  async telecharger(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('applicationId') id: string,
    @Param('sauvegardeId') sauvegardeId: string,
    @Param('element') element: string,
  ): Promise<Buffer> {
    const application = await this.application(req, id);
    const sauvegarde = await this.sauvegarde(application, sauvegardeId);
    if (!/^[A-Za-z0-9_.-]{1,120}$/.test(element))
      throw new ErreurMetier('BACKUP_ELEMENT_NOT_FOUND', 404, 'élément introuvable');
    const m = this.moteur();
    const auteur = req.souverain?.plateforme !== undefined ? contextePlateforme(req).auteur : contexteDe(req).auteur;
    const r = await telecharger(m, { sauvegardeId: sauvegarde, element, auteur });
    void rep.header('content-type', 'application/octet-stream');
    void rep.header('content-disposition', `attachment; filename="${element}.age"`);
    void rep.header('x-content-sha256', r.sha256);
    void rep.header('x-content-type-options', 'nosniff');
    void rep.header('cache-control', 'no-store');
    return Buffer.from(r.octets);
  }
}

/** Contrôleurs de l'API (source unique : le module et l'inventaire des routes en dérivent). */
/**
 * CLU-04 à CLU-08, E-20 : nœuds. Côté administration : jetons d'inscription, liste, actions (tâches 202, une route
 * par action pour que chacune porte son droit). Côté agent : inscription (jeton d'usage unique), signal de vie,
 * adhésion à la grappe (jeton d'amorçage remis une fois, après approbation).
 */
@Controller('api/v1')
class ControleurNoeuds {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  @Get('nodes')
  @Plateforme('noeud.lire')
  async lister(): Promise<unknown> {
    const l = await listerNoeuds(this.config.pool);
    return {
      elements: l.map((n) => ({
        ...n,
        dernierSignal: n.dernierSignal === null ? null : horodatage(n.dernierSignal),
      })),
      suivant: null,
    };
  }

  @Post('nodes/enrollment-tokens')
  @Plateforme('jeton_noeud.creer')
  async creerJeton(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const n = validerCorps('creerJetonInscription', corps) as { region: string; roles: string[] };
    const r = await idempotentPlateforme(this.config, req, 'creerJetonInscription', corps, async (c, x) => {
      const j = await creerJetonInscription(c, x, n.region, n.roles);
      return { statut: 201, reponse: { jeton: j.jeton, expireLe: horodatage(j.expireLe), noeudId: j.noeudId } };
    });
    return envoyer(rep, r);
  }

  @Post('nodes/:noeudId/actions/approuver')
  @Plateforme('noeud.approuver')
  approuver(
    @Req() q: Requete,
    @Res({ passthrough: true }) r: FastifyReply,
    @Param('noeudId') id: string,
    @Body() b: unknown,
  ): Promise<unknown> {
    return this.agir(q, r, id, b, 'approuver');
  }

  @Post('nodes/:noeudId/actions/rejeter')
  @Plateforme('noeud.approuver')
  rejeter(
    @Req() q: Requete,
    @Res({ passthrough: true }) r: FastifyReply,
    @Param('noeudId') id: string,
    @Body() b: unknown,
  ): Promise<unknown> {
    return this.agir(q, r, id, b, 'rejeter');
  }

  @Post('nodes/:noeudId/actions/mettre_en_quarantaine')
  @Plateforme('noeud.approuver')
  quarantaine(
    @Req() q: Requete,
    @Res({ passthrough: true }) r: FastifyReply,
    @Param('noeudId') id: string,
    @Body() b: unknown,
  ): Promise<unknown> {
    return this.agir(q, r, id, b, 'mettre_en_quarantaine');
  }

  @Post('nodes/:noeudId/actions/reinstaller')
  @Plateforme('noeud.approuver')
  reinstaller(
    @Req() q: Requete,
    @Res({ passthrough: true }) r: FastifyReply,
    @Param('noeudId') id: string,
    @Body() b: unknown,
  ): Promise<unknown> {
    return this.agir(q, r, id, b, 'reinstaller');
  }

  @Post('nodes/:noeudId/actions/cordonner')
  @Plateforme('noeud.maintenance')
  cordonner(
    @Req() q: Requete,
    @Res({ passthrough: true }) r: FastifyReply,
    @Param('noeudId') id: string,
    @Body() b: unknown,
  ): Promise<unknown> {
    return this.agir(q, r, id, b, 'cordonner');
  }

  @Post('nodes/:noeudId/actions/decordonner')
  @Plateforme('noeud.maintenance')
  decordonner(
    @Req() q: Requete,
    @Res({ passthrough: true }) r: FastifyReply,
    @Param('noeudId') id: string,
    @Body() b: unknown,
  ): Promise<unknown> {
    return this.agir(q, r, id, b, 'decordonner');
  }

  @Post('nodes/:noeudId/actions/vidanger')
  @Plateforme('noeud.maintenance')
  vidanger(
    @Req() q: Requete,
    @Res({ passthrough: true }) r: FastifyReply,
    @Param('noeudId') id: string,
    @Body() b: unknown,
  ): Promise<unknown> {
    return this.agir(q, r, id, b, 'vidanger');
  }

  @Post('nodes/:noeudId/actions/terminer_vidange')
  @Plateforme('noeud.maintenance')
  terminerVidange(
    @Req() q: Requete,
    @Res({ passthrough: true }) r: FastifyReply,
    @Param('noeudId') id: string,
    @Body() b: unknown,
  ): Promise<unknown> {
    return this.agir(q, r, id, b, 'terminer_vidange');
  }

  @Post('nodes/:noeudId/actions/annuler')
  @Plateforme('noeud.maintenance')
  annuler(
    @Req() q: Requete,
    @Res({ passthrough: true }) r: FastifyReply,
    @Param('noeudId') id: string,
    @Body() b: unknown,
  ): Promise<unknown> {
    return this.agir(q, r, id, b, 'annuler');
  }

  @Post('nodes/:noeudId/actions/retirer')
  // S2-1 : la double approbation (E-32 §4) n'est PAS appliquée par cette route : elle ne la déclare donc pas gérée et
  // la garde répond 403 APPROVAL_REQUIRED (échec fermé, comme organisation.supprimer). Le mécanisme de seconde
  // approbation est une décision du MOA en attente (docs/suivi/coordination.md).
  @Plateforme('noeud.retirer')
  retirer(
    @Req() q: Requete,
    @Res({ passthrough: true }) r: FastifyReply,
    @Param('noeudId') id: string,
    @Body() b: unknown,
  ): Promise<unknown> {
    return this.agir(q, r, id, b, 'retirer');
  }

  private async agir(
    req: Requete,
    rep: FastifyReply,
    id: string,
    corps: unknown,
    evenement: ActionNoeud,
  ): Promise<unknown> {
    identifiant(id, 'NODE_NOT_FOUND');
    const p = validerCorps('agirSurNoeud', corps) as { empreinteComparee?: string; motif?: string };
    if (evenement === 'approuver' && p.empreinteComparee === undefined)
      throw new ErreurMetier('VALIDATION_FAILED', 422, 'empreinteComparee obligatoire pour approuver (E-20)');
    const r = await idempotentPlateforme(this.config, req, `agirSurNoeud:${evenement}`, corps, async (c, x) => {
      const n = await c.query('SELECT 1 FROM noeuds WHERE id = $1', [id]);
      if (n.rowCount !== 1) throw new ErreurMetier('NODE_NOT_FOUND', 404, 'nœud introuvable');
      const tacheId = await creerTache(c, x, {
        organisationId: null,
        type: `noeud.${evenement}`,
        ressourceId: id,
        parametres: { demandeur: x.auteur, correlation: x.correlation, ...p },
      });
      await auditer(c, {
        auteur: x.auteur,
        action: `noeud.demande_${evenement}`,
        ressource: `noeud/${id}`,
        apres: { tache: tacheId, ...(p.motif !== undefined ? { motif: p.motif } : {}) },
        ...(x.adresse ? { adresse: x.adresse } : {}),
      });
      return { statut: 202, reponse: { tacheId, etat: 'EN_FILE', ressourceId: id } };
    });
    return envoyer(rep, r, `/api/v1/jobs/${(r.reponse as { tacheId: string }).tacheId}`);
  }

  @Post('agent/inscription')
  @Publique(POLITIQUES.inscriptionNoeud)
  async inscription(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const n = validerCorps('inscrireNoeud', corps) as { jeton: string; empreinteEk: string; nomHote: string };
    const x = {
      auteur: `agent-ip:${cleAdresse(req.ip)}`,
      correlation: req.souverain?.correlation ?? '',
      adresse: req.ip,
    };
    const r = await executerUneFois(
      this.config.pool,
      { organisation: 'plateforme', principal: `inscription-ip:${cleAdresse(req.ip)}`, operation: 'inscrireNoeud' },
      req.headers['idempotency-key'] as string,
      corps,
      async () => ({ statut: 201, reponse: await inscrire(this.config.pool, x, n) }),
    );
    return envoyer(rep, r);
  }

  @Post('agent/signal')
  @HttpCode(200)
  @Publique(POLITIQUES.agentNoeud)
  async signal(@Req() req: Requete, @Body() corps: unknown): Promise<unknown> {
    const n = validerCorps('signalerNoeud', corps) as { inventaire?: Record<string, unknown>; empreinteEk?: string };
    const x = { auteur: 'agent', correlation: req.souverain?.correlation ?? '', adresse: req.ip };
    // Le signal est idempotent par nature (horodatage du serveur) : la clé est exigée, la réponse n'est pas gardée.
    return signaler(this.config.pool, x, jeton(req.headers.authorization), n.inventaire, n.empreinteEk);
  }

  @Post('agent/adhesion')
  @Publique(POLITIQUES.agentNoeud)
  async adhesion(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Body() corps: unknown,
  ): Promise<unknown> {
    validerCorps('adhesionNoeud', corps);
    const grappe = this.config.grappe;
    if (grappe === undefined) throw new ErreurMetier('CLUSTER_UNAVAILABLE', 503, 'grappe de la région injoignable');
    const brut = jeton(req.headers.authorization);
    const x = { auteur: 'agent', correlation: req.souverain?.correlation ?? '', adresse: req.ip };
    const r = await executerUneFois(
      this.config.pool,
      {
        organisation: 'plateforme',
        principal: `agent:${createHash('sha256')
          .update(brut ?? '')
          .digest('hex')
          .slice(0, 32)}`,
        operation: 'adhesionNoeud',
      },
      req.headers['idempotency-key'] as string,
      corps,
      async () => ({ statut: 201, reponse: await adhesion(this.config.pool, x, brut, grappe) }),
    );
    return envoyer(rep, r);
  }
}

/**
 * T2-08 — médias d'une application (DAT-10, DAT-11, DAT-12) : le client dépose directement sur le stockage par
 * URL présignée (corps hors API), l'API réserve le quota, contrôle et promeut l'objet, puis le sert. Droits : portées
 * `applications:ecrire` (envoi, promotion) et `applications:lire` (service) ; mêmes limites de débit et même
 * cloisonnement par organisation que les autres routes. Une demande d'envoi rejouée avec la même Idempotency-Key
 * rend la même réservation (URL re-signées, jamais conservées) ; les réservations abandonnées sont purgées.
 */
@Controller('api/v1')
class ControleurMedias {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  private medias(): ConfigMedias {
    const m = this.config.medias;
    if (m === undefined) throw new ErreurMetier('MEDIA_UNAVAILABLE', 503, 'stockage des médias non configuré');
    return m;
  }

  /** Application de l'organisation du jeton ; une autre organisation est introuvable (aucune fuite d'existence). */
  private async application(req: Requete, id: string): Promise<{ locataire: string; application: string }> {
    const x = contexteDe(req);
    identifiant(id);
    const r = await this.config.pool.query<{ identifiant_technique: string }>(
      `SELECT identifiant_technique FROM applications
       WHERE id = $1 AND organisation_id = $2 AND etat NOT IN ('SUPPRESSION', 'SUPPRIMEE')`,
      [id, x.principal.organisationId],
    );
    const a = r.rows[0];
    if (a === undefined) throw new ErreurMetier('NOT_FOUND', 404, 'ressource introuvable');
    return { locataire: x.principal.organisationId, application: a.identifiant_technique };
  }

  @Post('applications/:applicationId/media/uploads')
  @Exige('applications:ecrire')
  async demanderEnvoi(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('applicationId') id: string,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const m = this.medias();
    const n = validerCorps('demanderEnvoiMedia', corps) as {
      cle: string;
      type: string;
      taille: number;
      fractionne?: boolean;
    };
    const a = await this.application(req, id);
    const maintenant = (this.config.horloge ?? (() => new Date()))();
    const echeanceMs = m.echeanceMs ?? 3_600_000;
    const acces = m.portes(a).acces;
    // Idempotency-Key honorée : un rejeu rend la MÊME réservation (le quota n'est pas compté deux fois). La réponse
    // conservée (24 h) ne contient AUCUNE URL présignée (elle serait masquée, ADM-12) : les URL sont re-signées
    // depuis la réservation, tant qu'elle est ouverte.
    const r = await idempotent(this.config, req, 'demanderEnvoiMedia', corps, async () => {
      const e = await demanderEnvoi({
        registre: m.registre,
        acces,
        ...a,
        cle: n.cle,
        typeDeclare: n.type,
        taille: n.taille,
        fichierOctets: m.fichierOctets,
        plafonds: m.plafonds,
        ...(n.fractionne === true ? { fractionne: true } : {}),
        maintenant,
        echeanceMs,
      });
      if ('refus' in e) {
        const c = e.refus.code;
        const statut =
          c === 'FICHIER_TROP_GRAND' ? 413 : c === 'QUOTA_APPLICATION' || c === 'QUOTA_LOCATAIRE' ? 507 : 422;
        throw new ErreurMetier(
          c === 'QUOTA_APPLICATION' || c === 'QUOTA_LOCATAIRE' ? 'STORAGE_QUOTA_EXCEEDED' : 'MEDIA_REFUSED',
          statut,
          'envoi refusé',
          [{ chemin: '/', code: c }],
        );
      }
      return {
        statut: 201,
        reponse: {
          reservation: e.reservation,
          type: e.typeDeclare,
          taille: n.taille,
          expireLe: horodatage(new Date(maintenant.getTime() + echeanceMs)),
          ...(e.fractionne !== undefined
            ? { fractionne: { taillePartie: e.fractionne.plan.taillePartie, nombreParties: e.fractionne.plan.nombre } }
            : {}),
        },
      };
    });
    const res = await m.registre.lire(r.reponse.reservation);
    void rep.code(r.statut);
    if (r.rejoue) void rep.header('idempotent-replayed', 'true');
    if (res?.etat !== 'RESERVEE' || res.type === null) return r.reponse;
    const fractionne = r.reponse.fractionne;
    return {
      ...r.reponse,
      ...(fractionne === undefined ? { url: urlEnvoiUnique(acces, res.id, res.type, res.octets) } : {}),
      ...(fractionne !== undefined
        ? {
            fractionne: {
              ...fractionne,
              ouverture: urlsFractionnees(acces, res.id, res.type, res.octets).ouverture,
            },
          }
        : {}),
    };
  }

  @Post('applications/:applicationId/media/uploads/:reservationId/parts')
  @HttpCode(200)
  @Exige('applications:ecrire')
  async partie(
    @Req() req: Requete,
    @Param('applicationId') id: string,
    @Param('reservationId') reservation: string,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const m = this.medias();
    const n = validerCorps('signerPartieMedia', corps) as { identifiant: string; numero: number; taille: number };
    const a = await this.application(req, id);
    const res = await m.registre.lire(identifiant(reservation));
    if (
      res?.locataire !== a.locataire ||
      res.application !== a.application ||
      res.etat !== 'RESERVEE' ||
      res.type === null
    )
      throw new ErreurMetier('NOT_FOUND', 404, 'ressource introuvable');
    // DAT-12 : UN SEUL envoi fractionné par réservation. Le premier identifiant présenté lui est lié ; tout autre
    // est refusé, sinon N envois ouverts multiplient la taille réservée par N.
    if ((await m.registre.lierUpload(res.id, n.identifiant)) !== n.identifiant)
      throw new ErreurMetier('PART_REFUSED', 422, 'un seul envoi fractionné par réservation');
    try {
      return {
        url: urlsFractionnees(m.portes(a).acces, res.id, res.type, res.octets).partie(
          n.identifiant,
          n.numero,
          n.taille,
        ),
      };
    } catch (e) {
      // DAT-12 : numéro hors de la réservation ou taille autre que celle imposée : aucune URL n'est signée.
      if (e instanceof RangeError) throw new ErreurMetier('PART_REFUSED', 422, e.message);
      throw e;
    }
  }

  @Post('applications/:applicationId/media/uploads/:reservationId/completion')
  @HttpCode(200)
  @Exige('applications:ecrire')
  async achevement(
    @Req() req: Requete,
    @Param('applicationId') id: string,
    @Param('reservationId') reservation: string,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const m = this.medias();
    const n = validerCorps('acheverEnvoiMedia', corps) as { identifiant: string };
    const a = await this.application(req, id);
    const res = await m.registre.lire(identifiant(reservation));
    if (
      res?.locataire !== a.locataire ||
      res.application !== a.application ||
      res.etat !== 'RESERVEE' ||
      res.type === null
    )
      throw new ErreurMetier('NOT_FOUND', 404, 'ressource introuvable');
    if (res.uploadId !== n.identifiant)
      throw new ErreurMetier('PART_REFUSED', 422, 'cet envoi fractionné n’est pas celui de la réservation');
    return { url: urlsFractionnees(m.portes(a).acces, res.id, res.type, res.octets).achevement(n.identifiant) };
  }

  @Post('applications/:applicationId/media/uploads/:reservationId/actions/promouvoir')
  @HttpCode(200)
  @Exige('applications:ecrire')
  async promouvoir(
    @Req() req: Requete,
    @Param('applicationId') id: string,
    @Param('reservationId') reservation: string,
  ): Promise<unknown> {
    const m = this.medias();
    const a = await this.application(req, id);
    const portes = m.portes(a);
    const r = await promouvoir({
      registre: m.registre,
      quarantaine: portes.quarantaine,
      servi: portes.servi,
      analyseur: m.analyseur,
      ...a,
      reservation: identifiant(reservation),
      fichierOctets: m.fichierOctets,
      ...(m.typesAdmis ? { typesAdmis: m.typesAdmis } : {}),
      ...(m.sensible !== undefined ? { sensible: m.sensible } : {}),
      ...(m.cleDonnees ? { cleDonnees: m.cleDonnees } : {}),
      ...(m.attentePublicationMs !== undefined ? { attentePublicationMs: m.attentePublicationMs } : {}),
      journal: (e) => this.config.journal?.('info', 'médias', { ...e }),
    });
    if ('refus' in r) {
      if (r.refus.code === 'RESERVATION_INCONNUE') throw new ErreurMetier('NOT_FOUND', 404, 'ressource introuvable');
      throw new ErreurMetier('MEDIA_REFUSED', 422, 'fichier refusé', [{ chemin: '/', code: r.refus.code }]);
    }
    return r;
  }

  @Get('applications/:applicationId/media')
  @Exige('applications:lire')
  async lire(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Param('applicationId') id: string,
    @Query('cle') cle: string | undefined,
    @Query('affichage') affichage: string | undefined,
  ): Promise<unknown> {
    const m = this.medias();
    if (typeof cle !== 'string' || cle === '' || (affichage !== undefined && affichage !== 'integre'))
      throw new ErreurMetier('VALIDATION_FAILED', 400, 'paramètres cle et affichage invalides');
    const a = await this.application(req, id);
    // Le type et la clé viennent de la réservation CONFIRMEE : jamais de la requête.
    const res = await m.registre.lireConfirmee(a.locataire, a.application, cle);
    if (res === null) throw new ErreurMetier('NOT_FOUND', 404, 'ressource introuvable');
    const cleDonnees = res.chiffre ? await m.cleDonnees?.(a.locataire) : undefined;
    if (res.chiffre && cleDonnees === undefined)
      throw new ErreurMetier('MEDIA_UNAVAILABLE', 503, 'clé de données absente');
    const s = await servirMedia({
      depot: m.portes(a).servi,
      cle: res.cle,
      typeStocke: res.type ?? '',
      nomFichier: res.cle.split('/').pop() ?? 'fichier',
      ...(cleDonnees ? { cleChiffrement: cleDonnees } : {}),
      integre: affichage === 'integre',
    });
    if (s.statut === 404) throw new ErreurMetier('NOT_FOUND', 404, 'ressource introuvable');
    // Les en-têtes de service (type sûr, disposition, nosniff, CSP sandbox) remplacent ceux de l'API.
    for (const [k, v] of Object.entries(s.entetes)) void rep.header(k, v);
    void rep.code(200);
    return Buffer.from(s.corps);
  }
}

// SEC-10 : approbation des dérogations (derogations-routes.ts) ; les outils de ce fichier lui sont remis ici.
const ControleurDerogations = creerControleurDerogations({
  CONFIG,
  Plateforme,
  identifiant,
  envoyer,
  idempotentPlateforme,
});

// P0-1 : réglages de la plateforme modifiables à chaud (reglages-plateforme-routes.ts), mêmes outils.
const ControleurReglages = creerControleurReglages({
  CONFIG,
  Plateforme,
  identifiant,
  envoyer,
  idempotentPlateforme,
});

/** D32, FIN-01 : portail des clients (portail-clients.ts) : /moi, renommer, tarifs publics, déconnexion. */
const ControleurPortail = creerControleurPortail({
  CONFIG,
  Exige,
  Publique,
  anonyme: POLITIQUES.anonyme,
  contexteDe,
  memeOrganisation,
  idempotent,
  envoyer,
});

/** APP-03 : dépôt de l'archive d'un site statique (fichier à part : sites-statiques.ts). */
const ControleurSitesStatiques = creerControleurSitesStatiques({
  CONFIG,
  Exige,
  contexteDe,
  memeOrganisation,
  idempotent,
  envoyer,
  identifiant,
});

/** APP-03, APP-05, APP-06 : dépôt de code et de base, construction, déploiement chaîné (depots-sources.ts). */
const ControleurDepotsSources = creerControleurDepotsSources({
  CONFIG,
  Exige,
  contexteDe,
  memeOrganisation,
  idempotent,
  envoyer,
  identifiant,
});

/** DNS-04 à DNS-09 : routes /domains (domaines.ts). */
const ControleurDomaines = creerControleurDomaines({
  CONFIG,
  Plateforme,
  Exige,
  contexteDe,
  identifiant,
  envoyer,
  idempotent,
  idempotentPlateforme,
});

/** EXP-05, EXP-06 : routes des changements (fichier à part : routes-changements.ts). */
const ControleurChangements = creerControleurChangements({
  CONFIG,
  Plateforme,
  contextePlateforme,
  idempotentPlateforme,
  envoyer,
  identifiant,
});

/**
 * PRF-04 : débits montants mesurés par région (infra/reseau/mesure-montante.sh). Le panneau lit la capacité ICI ;
 * une région sans mesure n'apparaît pas (jamais de 0). Dépôt réservé à la gestion des régions.
 */
@Controller('api/v1')
class ControleurMesuresMontantes {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  @Get('uplink-capacity')
  @Plateforme('noeud.lire')
  async lire(): Promise<unknown> {
    const l = await capacitesMontantes(this.config.pool);
    return { elements: l.map((r) => ({ ...r, mesureLe: horodatage(r.mesureLe) })), suivant: null };
  }

  @Post('uplink-measurements')
  @Plateforme('region.gerer')
  async deposer(
    @Req() req: Requete,
    @Res({ passthrough: true }) rep: FastifyReply,
    @Body() corps: unknown,
  ): Promise<unknown> {
    const m = validerCorps('deposerMesuresMontantes', corps) as { region: string; liaison: string; sorties: unknown[] };
    const r = await idempotentPlateforme(this.config, req, 'deposerMesuresMontantes', corps, async (c) => ({
      statut: 201,
      reponse: { series: await enregistrerMesures(c, m.region, m.liaison, m.sorties) },
    }));
    return envoyer(rep, r);
  }
}

/**
 * T3-10 (AUT-12, OBS-02) : actions automatiques de la remédiation (panneau) et état du disjoncteur par région (métrique
 * `remediation_disjoncteur_ouvert`, règle Prometheus RemediationDisjoncteurDeclenche). Lecture seule : le droit est celui de la
 * lecture de l'infrastructure (`noeud.lire` : super-administrateur, opérateur, auditeur, portée globale) ; un compte de
 * locataire, qui ne voit que son organisation, n'a aucun accès à ces ressources de la plateforme (403). Le réarmement du
 * disjoncteur reste manuel et hors de ces routes.
 */
@Controller('api/v1')
class ControleurRemediations {
  constructor(@Inject(CONFIG) private readonly config: ConfigApi) {}

  @Get('remediations')
  @Plateforme('noeud.lire')
  async lister(@Query() q: Record<string, unknown>): Promise<unknown> {
    const region = q['region'];
    if (region !== undefined && (typeof region !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(region)))
      throw new ErreurMetier('VALIDATION_FAILED', 400, 'region invalide');
    const brut = q['limite'];
    const limite =
      brut === undefined ? undefined : typeof brut === 'string' && /^\d{1,3}$/.test(brut) ? Number(brut) : 0;
    if (limite !== undefined && (limite < 1 || limite > 500))
      throw new ErreurMetier('VALIDATION_FAILED', 400, 'limite : entier entre 1 et 500');
    const l = await listerActions(this.config.pool, {
      ...(region !== undefined ? { region } : {}),
      ...(limite !== undefined ? { limite } : {}),
    });
    return { elements: l, suivant: null };
  }

  /** Exposition texte Prometheus : 1 = disjoncteur ouvert (actions automatiques gelées), 0 = fermé. */
  @Get('remediations/metrics')
  @Plateforme('noeud.lire')
  async metriques(@Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
    void rep.header('content-type', 'text/plain; version=0.0.4; charset=utf-8');
    return metriquesDisjoncteur(this.config.pool);
  }
}

const CONTROLEURS = [
  ControleurAudit,
  ControleurSecours,
  ControleurConnexion,
  ControleurPlateforme,
  ControleurActionsOrganisation,
  ControleurOrganisations,
  ControleurTaches,
  ControleurCrochets,
  ControleurNoeuds,
  ControleurApplications,
  ControleurMedias,
  ControleurSitesStatiques,
  ControleurPortail,
  ControleurDepotsSources,
  creerControleurAcces({ CONFIG }),
  creerControleurServicesTransverses({ CONFIG }),
  creerControleurPontCourriel({ CONFIG }),
  creerControleurHorsConnexion({ CONFIG, Exige, contexteDe }),
  creerControleurChoixHorsConnexion({ CONFIG, Exige, contexteDe, memeOrganisation, idempotent, envoyer, identifiant }),
  creerControleurIdentiteVisiteurs({ CONFIG, Exige, contexteDe, idempotent, envoyer, identifiant }),
  ControleurSauvegardes,
  ControleurDerogations,
  ControleurReglages,
  ControleurDomaines,
  // FIN-01 à FIN-06 : facturation et modèle de coûts (facturation.ts).
  creerControleurFacturation({
    CONFIG,
    Plateforme,
    Exige,
    contexteDe,
    contextePlateforme,
    identifiant,
    envoyer,
    idempotentPlateforme,
  }),
  ControleurChangements,
  ControleurMesuresMontantes,
  ControleurRemediations,
  ...creerControleursMaintenance({
    CONFIG,
    Plateforme,
    contextePlateforme,
    idempotentPlateforme,
    envoyer,
    identifiant,
  }),
] as const;

export interface RoutePlateforme {
  readonly methode: 'GET' | 'POST' | 'PUT';
  readonly chemin: string;
  readonly action: string;
  readonly propre: boolean;
  readonly conditionsGerees: readonly Condition[];
}

/**
 * ADM-01 : inventaire, tiré des métadonnées réelles des contrôleurs, de chaque route de la plateforme et de
 * l'action de la table des droits qui la garde (un test l'éprouve rôle par rôle contre l'API).
 */
export function routesPlateforme(): RoutePlateforme[] {
  const routes: RoutePlateforme[] = [];
  for (const c of CONTROLEURS) {
    const base = String(Reflect.getMetadata('path', c) ?? '');
    const proto = c.prototype as unknown as Record<string, unknown>;
    for (const nom of Object.getOwnPropertyNames(proto)) {
      const h = proto[nom];
      if (typeof h !== 'function' || nom === 'constructor') continue;
      const action = Reflect.getMetadata(PLATEFORME, h) as string | undefined;
      const m = Reflect.getMetadata('method', h) as number | undefined;
      if (action === undefined || m === undefined) continue;
      routes.push({
        methode: m === 0 ? 'GET' : m === 2 ? 'PUT' : 'POST',
        chemin: `/${base}/${String(Reflect.getMetadata('path', h) ?? '')}`.replace(/\/+/g, '/').replace(/\/$/, ''),
        action,
        propre: Reflect.getMetadata(PROPRE, h) === true,
        conditionsGerees: (Reflect.getMetadata(CONDITIONS_GEREES, h) as readonly Condition[] | undefined) ?? [],
      });
    }
  }
  return routes;
}

/** Construit l'application ; `ecouter` est laissé à l'appelant (tests : injection sans port ouvert). */
export async function creerServeur(config: ConfigApi): Promise<Serveur> {
  controlerConfig(config);
  const limiteur = new LimiteurDebit(
    config.valkey,
    (e) => {
      config.journal?.('alerte', 'limitation de débit en mode dégradé (Valkey injoignable)', {
        nom: e instanceof Error ? e.name : '',
      });
    },
    Date.now,
    config.espaceValkey,
    // P0-1 : rafale et débit des lectures et écritures lus à chaud (réglages de la plateforme).
    politiqueReglable(serviceReglages(config.pool)),
  );

  @Module({
    controllers: [...CONTROLEURS],
    providers: [
      { provide: CONFIG, useValue: config },
      { provide: LIMITEUR, useValue: limiteur },
      { provide: APP_GUARD, useClass: Garde },
      { provide: APP_FILTER, useClass: Filtre },
    ],
  })
  class ModuleApi {}

  const adaptateur = new FastifyAdapter({ bodyLimit: 1024 * 1024, trustProxy: false, return503OnClosing: true });
  // Journal du cadre coupé : la plateforme journalise elle-même, sans données de requête (ADM-12).
  // NestApplicationOptions n'est exporté que comme type : un littéral est la seule forme possible.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  const app = await NestFactory.create<NestFastifyApplication>(ModuleApi, adaptateur, { logger: false });
  const f = app.getHttpAdapter().getInstance();
  const horloge = config.horloge ?? (() => new Date());

  // API-02 et API-05 : corrélation et en-têtes de version sur toute réponse, avant tout routage.
  f.addHook('onRequest', async (req: Requete, rep) => {
    const correlation = correlationDe(req.headers);
    req.souverain = { correlation };
    void rep
      .header('x-correlation-id', correlation)
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    const v = /^\/api\/([^/?]+)/.exec(req.url)?.[1];
    if (v === undefined) throw new ErreurMetier('NOT_FOUND', 404, 'ressource ou route inconnue');
    void rep.headers(entetesVersion(v, horloge()));
  });

  await app.init();

  // API-02 : JSON mal formé → 400 MALFORMED_JSON. L'analyseur par défaut de Fastify est conservé (protection
  // contre l'empoisonnement de __proto__ et constructor : refus) ; seule son erreur est traduite.
  // Seul application/json est accepté (tout autre type : 415), y compris text/plain que Fastify admet d'office.
  const analyseur = f.getDefaultJsonParser('error', 'error');
  f.removeAllContentTypeParsers();
  f.addContentTypeParser('application/json', { parseAs: 'string' }, (req, corps, fait) => {
    const texte = typeof corps === 'string' ? corps : corps.toString('utf8');
    if (texte === '') {
      fait(null, undefined);
      return;
    }
    void analyseur(req, texte, (e, v) => {
      fait(e === null ? null : new ErreurMetier('MALFORMED_JSON', 400, 'corps JSON mal formé ou refusé'), v);
    });
  });

  let relais: RelaisTempsReel | undefined;
  if (config.abonneValkey !== undefined) {
    relais = new RelaisTempsReel(
      config.pool,
      config.abonneValkey,
      config.tamponTempsReel,
      config.espaceValkey,
      config.battementTempsReel,
    );
    const r = relais;
    f.server.on('upgrade', (req: IncomingMessage, socket: Duplex, tete: Buffer) => {
      void mettreANiveau(config, limiteur, r, req, socket, tete);
    });
  }
  await f.ready();
  // DAT-12 : purge des réservations d'envoi abandonnées (quota rendu, quarantaine vidée), un tour à la fois.
  const medias = config.medias;
  const arreterPurge =
    medias === undefined || medias.purgeMs === 0
      ? undefined
      : demarrerPurgeReservations(
          medias.registre,
          (r) => medias.portes(r).quarantaine,
          (message, champs) => config.journal?.('alerte', message, champs),
          horloge,
          medias.purgeMs,
          (r) => medias.portes(r).servi,
        );
  return {
    app,
    ...(relais !== undefined ? { relais } : {}),
    fermer: async () => {
      await arreterPurge?.();
      await relais?.fermer();
      await app.close();
    },
  };
}

/** API-06 : mise à niveau WebSocket — mêmes contrôles qu'une requête (version, jeton, portée, débit, origine). */
async function mettreANiveau(
  config: ConfigApi,
  limiteur: LimiteurDebit,
  relais: RelaisTempsReel,
  req: IncomingMessage,
  socket: Duplex,
  tete: Buffer,
): Promise<void> {
  const correlation = correlationDe(req.headers);
  try {
    const url = new URL(req.url ?? '/', 'http://local');
    const v = /^\/api\/([^/]+)\/events$/.exec(url.pathname)?.[1];
    if (v === undefined) throw new ErreurMetier('NOT_FOUND', 404, 'ressource ou route inconnue');
    entetesVersion(v, (config.horloge ?? (() => new Date()))());
    // CLU-22 : le flux temps réel est une lecture ; refusé tant que le plan de contrôle est en reconstruction.
    if (config.etatQuorum !== undefined) await garderRequete(config.etatQuorum, 'GET');
    const origine = req.headers.origin;
    const params = [...url.searchParams.keys()];
    if (params.some((p) => p !== 'depuis') || url.searchParams.getAll('depuis').length > 1)
      throw new ErreurMetier('FILTER_UNKNOWN', 400, 'seul le paramètre depuis est admis');
    const depuisBrut = url.searchParams.get('depuis') ?? undefined;
    if (
      depuisBrut !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(depuisBrut)
    )
      throw new ErreurMetier('VALIDATION_FAILED', 400, 'depuis doit être un identifiant d’événement');
    // ADM-05 et ADM-10 : session du panneau (témoin, sans en-tête Authorization) → flux de la plateforme.
    const temoin = lireTemoin(req.headers.cookie, TEMOIN_SESSION);
    if (req.headers.authorization === undefined && temoin !== undefined && config.connexion !== undefined) {
      // CSWSH : un témoin est envoyé par le navigateur quelle que soit la page ; seule l'origine du panneau.
      if (origine !== config.connexion.origine)
        throw new ErreurMetier('ORIGIN_REFUSED', 403, 'origine non admise pour le flux temps réel');
      const s = await validerSession(config.pool, temoin, maintenantSur(config, 'flux temps réel du panneau')).catch(
        async (e: unknown) => {
          await limiteur.consommer(`ip:${cleAdresse(req.socket.remoteAddress ?? '')}`, POLITIQUES.anonyme);
          throw e;
        },
      );
      const peutSuivre = async (): Promise<boolean> => {
        const l = await compteActif(config.pool, s.sujet);
        const roles = (l?.roles ?? []).map((role) => ({ role, organisationId: null }));
        return l !== undefined && autoriser(roles, 'evenement.suivre', { organisationId: null }).permis;
      };
      if (!(await peutSuivre())) throw new ErreurMetier('FORBIDDEN', 403, 'droit requis : evenement.suivre');
      const d = await limiteur.consommer(`oidc:${s.sujet}`, POLITIQUES.lecture);
      if (!d.permis) throw new ErreurMetier('RATE_LIMITED', 429, 'trop de requêtes');
      await relais.accepter(req, socket, tete, {
        organisationId: FLUX_PLATEFORME,
        jetonId: `session:${s.session}`,
        ...(depuisBrut !== undefined ? { depuis: depuisBrut } : {}),
        revalider: async () => {
          // AUT-15 : horloge incertaine → le flux se ferme (échec fermé), jamais une session jugée sur une heure douteuse.
          let maintenant: Date;
          try {
            maintenant = maintenantSur(config, 'flux temps réel du panneau');
          } catch {
            return false;
          }
          return (await sessionEncoreValide(config.pool, s.session, maintenant)) && (await peutSuivre());
        },
      });
      return;
    }
    if (origine !== undefined && !(config.originesTempsReel ?? []).includes(origine))
      throw new ErreurMetier('ORIGIN_REFUSED', 403, 'origine non admise pour le flux temps réel');
    const brut = jeton(req.headers.authorization);
    let principal: PrincipalJeton;
    try {
      if (brut === undefined)
        throw new ErreurMetier('UNAUTHENTICATED', 401, 'jeton d’API requis (Authorization: Bearer)');
      principal = await authentifierJeton(config.pool, brut);
    } catch (e) {
      const d = await limiteur.consommer(`ip:${cleAdresse(req.socket.remoteAddress ?? '')}`, POLITIQUES.anonyme);
      if (!d.permis) throw new ErreurMetier('RATE_LIMITED', 429, 'trop de requêtes');
      throw e;
    }
    const d = await limiteur.consommer(`jeton:${principal.id}`, POLITIQUES.lecture);
    if (!d.permis) throw new ErreurMetier('RATE_LIMITED', 429, 'trop de requêtes');
    exigerPortee(principal, 'evenements:lire');
    const depuis = depuisBrut;
    const jetonBrut = brut;
    await relais.accepter(req, socket, tete, {
      organisationId: principal.organisationId,
      jetonId: principal.id,
      ...(depuis !== undefined ? { depuis } : {}),
      revalider: async () => {
        const p = await authentifierJeton(config.pool, jetonBrut);
        return p.organisationId === principal.organisationId && p.portees.has('evenements:lire');
      },
    });
  } catch (e) {
    const p = enProbleme(e, correlation, req.url?.split('?')[0]);
    const corps = JSON.stringify(p);
    socket.end(
      `HTTP/1.1 ${String(p.status)} ${p.title}\r\nContent-Type: ${TYPE_PROBLEME}\r\nX-Correlation-Id: ${correlation}\r\n` +
        `Content-Length: ${String(Buffer.byteLength(corps))}\r\nConnection: close\r\n\r\n${corps}`,
    );
  }
}
