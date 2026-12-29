/**
 * Back-office de maintenance et dispositions pour les postes d'amélioration (IA sous contrôle).
 *
 * Routes de la PLATEFORME (comptes OIDC, droits relus à chaque requête ; la session du compte de secours n'écrit pas ici) :
 *   GET  /maintenance/tableau                                  état consolidé                                  noeud.lire
 *   GET  /maintenance/fenetres                                 fenêtres de maintenance                         noeud.lire
 *   POST /maintenance/fenetres                                 planifie une fenêtre                            noeud.maintenance
 *   POST /maintenance/fenetres/{id}/actions/annuler            annule une fenêtre                              noeud.maintenance
 *   POST /maintenance/taches/{id}/actions/relancer             relance une tâche ECHOUEE                       noeud.maintenance
 *   POST /maintenance/files/actions/reprendre                  reprend les tâches ECHOUEE (50 au plus)         noeud.maintenance
 *   GET  /maintenance/services                                 services redémarrables (liste blanche)          noeud.lire
 *   POST /maintenance/services/{nom}/actions/redemarrer        redémarre un service de la liste blanche        noeud.maintenance
 *   POST /remediations/disjoncteur/actions/rearmer             réarme le disjoncteur d'une région              disjoncteur.lever
 *   GET  /maintenance/diagnostic                               paquet de diagnostic (JSON, sans secret)        audit.exporter
 *   GET  /maintenance/propositions                             propositions déposées par des postes            changement.lire
 *   GET|POST /maintenance/postes, POST .../{id}/actions/revoquer   jetons de poste d'amélioration              poste_amelioration.gerer
 * Routes d'un POSTE d'amélioration (jeton « pst_ » à portée réduite, aucune identité humaine) :
 *   GET /poste/jeton, /poste/etat, /poste/diagnostic, /poste/changements       poste:lire
 *   POST /poste/propositions                                                   poste:proposer
 *
 * Toute opération : droit, confirmation explicite (`confirmer: true`) et motif, journal d'audit scellé, Idempotency-Key.
 * Un jeton de poste ne peut ni approuver, ni refuser, ni déclencher, ni conclure un changement : ces routes exigent une
 * identité « oidc: » et n'acceptent pas « pst_ » ; une proposition est un changement en état DEMANDEE (ENG-10).
 */
import { existsSync, readFileSync } from 'node:fs';
import { Body, Controller, Get, Inject, Param, Post, Query, Req, Res, SetMetadata } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { demanderChangement, listerChangements } from '../domaine/changements.js';
import { assemblerDiagnostic, type PaquetScelle } from '../domaine/diagnostic.js';
import { JournalRecent, sourcesDiagnostic } from '../domaine/diagnostic-sources.js';
import { ErreurMetier } from '../domaine/erreurs.js';
import {
  authentifierJetonPoste,
  creerJetonPoste,
  exigerPorteePoste,
  listerJetonsPoste,
  ORIGINE_POSTE,
  revoquerJetonPoste,
  type PorteePoste,
  type PrincipalPoste,
} from '../domaine/jetons-poste.js';
import {
  alertesSuspendues,
  annulerFenetre,
  exigerConfirmation,
  lireTableau,
  listerFenetres,
  planifierFenetre,
  relancerTache,
  reprendreFile,
  redemarrerService,
  type Confirmation,
  type EtatFenetre,
  type PorteRedemarrage,
  type VersionsDeployees,
} from '../domaine/maintenance.js';
import type { Contexte } from '../domaine/organisations.js';
import { rearmerDisjoncteur } from '../domaine/remediation.js';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { executerUneFois } from '../donnees/idempotence.js';
import { POLITIQUES } from './debit.js';
import type { OutilsServeur } from './routes-changements.js';
import type { ConfigApi, Requete } from './serveur.js';
import { validerCorps } from './validation.js';

/**
 * Réglages du processus (versions déployées, porte de redémarrage, anneau du journal local), posés une fois par
 * principal.ts : évite d'élargir ConfigApi (fichier partagé). Absents : versions lues du paquet, redémarrage refusé.
 */
export interface ReglagesMaintenance {
  versions?: VersionsDeployees;
  redemarrage?: PorteRedemarrage;
  journalRecent?: JournalRecent;
}
const reglages: ReglagesMaintenance = {};
export function definirReglagesMaintenance(r: ReglagesMaintenance): void {
  delete reglages.versions;
  delete reglages.redemarrage;
  delete reglages.journalRecent;
  Object.assign(reglages, r);
}

function versionApi(): string {
  for (const u of [new URL('../../package.json', import.meta.url), new URL('../../../package.json', import.meta.url)])
    if (existsSync(u)) {
      const v = (JSON.parse(readFileSync(u, 'utf8')) as { version?: unknown }).version;
      if (typeof v === 'string') return v;
    }
  return 'inconnue';
}
const versions = (): VersionsDeployees =>
  reglages.versions ?? { api: versionApi(), panneau: 'non déclarée (SOUVERAIN_VERSIONS_DEPLOYEES absente)' };

const PUBLIQUE = 'souverain:publique';
const horodatage = (d: Date | null): string | null => (d === null ? null : d.toISOString());
const date = (brut: string): Date => {
  const d = new Date(brut);
  if (Number.isNaN(d.getTime())) throw new ErreurMetier('VALIDATION_FAILED', 400, 'horodatage invalide');
  return d;
};

const vueFenetre = (f: Awaited<ReturnType<typeof listerFenetres>>[number]): Record<string, unknown> => ({
  id: f.id,
  titre: f.titre,
  motif: f.motif,
  debut: f.debut.toISOString(),
  fin: f.fin.toISOString(),
  pageMaintenance: f.pageMaintenance,
  suspendreAlertes: f.suspendreAlertes,
  sites: f.sites,
  creePar: f.creePar,
  creeLe: f.creeLe.toISOString(),
  annuleeLe: horodatage(f.annuleeLe),
  annuleePar: f.annuleePar,
  motifAnnulation: f.motifAnnulation,
  etat: f.etat,
});

export function creerControleursMaintenance(o: OutilsServeur): (new (config: ConfigApi) => object)[] {
  const { Plateforme, contextePlateforme, idempotentPlateforme, envoyer, identifiant } = o;

  /** ENG-10 : la session du compte de secours (sujet « secours-… ») ne décide d'aucune opération de maintenance. */
  const sansSecours = (r: Requete): ReturnType<typeof contextePlateforme> => {
    const x = contextePlateforme(r);
    if (x.plateforme.sujet.startsWith('secours-'))
      throw new ErreurMetier('MAINTENANCE_BREAK_GLASS_REFUSED', 403, 'la session de secours n’écrit pas ici (ENG-10)');
    return x;
  };

  const produireDiagnostic = async (
    config: ConfigApi,
    auteur: string,
    adresse: string | undefined,
    masquerAdressesPrivees: boolean,
  ): Promise<PaquetScelle> => {
    const maintenant = (config.horloge ?? (() => new Date()))();
    const p = await assemblerDiagnostic(
      sourcesDiagnostic(config.pool, versions(), maintenant, () => reglages.journalRecent?.lire() ?? []),
      { masquerAdressesPrivees },
      maintenant,
    );
    await transaction(config.pool, async (c) => {
      await c.query(
        `INSERT INTO paquets_diagnostic (empreinte, demandeur, octets, masque, adresses_privees_masquees)
         VALUES ($1, $2, $3, $4, $5)`,
        [p.empreinte, auteur, p.octets, p.paquet.masque, masquerAdressesPrivees],
      );
      await auditer(c, {
        auteur,
        action: 'maintenance.diagnostic_exporte',
        ressource: `diagnostic/${p.empreinte}`,
        apres: { octets: p.octets, masque: p.paquet.masque, adressesPriveesMasquees: masquerAdressesPrivees },
        ...(adresse !== undefined ? { adresse } : {}),
      });
    });
    return p;
  };

  const envoyerDiagnostic = (rep: FastifyReply, p: PaquetScelle): string => {
    void rep.header('content-type', 'application/json; charset=utf-8');
    void rep.header(
      'content-disposition',
      `attachment; filename="diagnostic-${p.paquet.genereLe.replaceAll(/[:.]/g, '-')}.json"`,
    );
    void rep.header('x-diagnostic-empreinte', p.empreinte);
    return p.contenu;
  };

  @Controller('api/v1')
  class ControleurMaintenance {
    constructor(@Inject(o.CONFIG) private readonly config: ConfigApi) {}

    private maintenant(): Date {
      return (this.config.horloge ?? (() => new Date()))();
    }

    @Get('maintenance/tableau')
    @Plateforme('noeud.lire')
    async tableau(): Promise<unknown> {
      return lireTableau(this.config.pool, versions(), this.maintenant());
    }

    @Get('maintenance/fenetres')
    @Plateforme('noeud.lire')
    async fenetres(@Query() q: Record<string, unknown>): Promise<unknown> {
      const etat = q['etat'];
      if (
        etat !== undefined &&
        (typeof etat !== 'string' || !['PLANIFIEE', 'EN_COURS', 'TERMINEE', 'ANNULEE'].includes(etat))
      )
        throw new ErreurMetier('VALIDATION_FAILED', 400, 'etat : PLANIFIEE, EN_COURS, TERMINEE ou ANNULEE');
      const l = await listerFenetres(this.config.pool, etat === undefined ? {} : { etat: etat as EtatFenetre });
      return {
        elements: l.map(vueFenetre),
        suivant: null,
        alertesSuspendues: await alertesSuspendues(this.config.pool),
      };
    }

    @Post('maintenance/fenetres')
    @Plateforme('noeud.maintenance')
    async planifier(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      sansSecours(req);
      const n = validerCorps('planifierFenetreMaintenance', corps) as Partial<Confirmation> & {
        titre: string;
        motif: string;
        debut: string;
        fin: string;
        pageMaintenance?: boolean;
        suspendreAlertes?: boolean;
        sites?: string[];
      };
      exigerConfirmation(n);
      const r = await idempotentPlateforme(this.config, req, 'planifierFenetreMaintenance', corps, async (c, x) => ({
        statut: 201,
        reponse: vueFenetre(
          await planifierFenetre(c, x, {
            titre: n.titre,
            motif: n.motif,
            debut: date(n.debut),
            fin: date(n.fin),
            pageMaintenance: n.pageMaintenance === true,
            suspendreAlertes: n.suspendreAlertes === true,
            ...(n.sites !== undefined ? { sites: n.sites } : {}),
          }),
        ),
      }));
      return envoyer(rep, r, `/api/v1/maintenance/fenetres/${(r.reponse as { id: string }).id}`);
    }

    @Post('maintenance/fenetres/:fenetreId/actions/annuler')
    @Plateforme('noeud.maintenance')
    async annuler(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('fenetreId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      sansSecours(req);
      identifiant(id, 'MAINTENANCE_WINDOW_NOT_FOUND');
      const motif = exigerConfirmation(validerCorps('annulerFenetreMaintenance', corps) as Partial<Confirmation>);
      const r = await idempotentPlateforme(this.config, req, 'annulerFenetreMaintenance', corps, async (c, x) => ({
        statut: 200,
        reponse: vueFenetre(await annulerFenetre(c, x, id, motif)),
      }));
      return envoyer(rep, r);
    }

    @Post('maintenance/taches/:tacheId/actions/relancer')
    @Plateforme('noeud.maintenance')
    async relancer(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('tacheId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      sansSecours(req);
      identifiant(id, 'JOB_NOT_FOUND');
      const motif = exigerConfirmation(validerCorps('relancerTacheMaintenance', corps) as Partial<Confirmation>);
      const r = await idempotentPlateforme(this.config, req, 'relancerTacheMaintenance', corps, async (c, x) => ({
        statut: 200,
        reponse: { tacheId: id, etat: await relancerTache(c, x, id, motif) },
      }));
      return envoyer(rep, r);
    }

    @Post('maintenance/files/actions/reprendre')
    @Plateforme('noeud.maintenance')
    async reprendre(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      sansSecours(req);
      const n = validerCorps('reprendreFileMaintenance', corps) as Partial<Confirmation> & {
        type?: string;
        max?: number;
      };
      const motif = exigerConfirmation(n);
      const r = await idempotentPlateforme(this.config, req, 'reprendreFileMaintenance', corps, async (c, x) => ({
        statut: 200,
        reponse: await reprendreFile(c, x, {
          ...(n.type !== undefined ? { type: n.type } : {}),
          max: n.max ?? 10,
          motif,
        }),
      }));
      return envoyer(rep, r);
    }

    @Get('maintenance/services')
    @Plateforme('noeud.lire')
    services(): unknown {
      return {
        elements: reglages.redemarrage?.services ?? [],
        suivant: null,
        configure: reglages.redemarrage !== undefined,
      };
    }

    @Post('maintenance/services/:nom/actions/redemarrer')
    @Plateforme('noeud.maintenance')
    async redemarrer(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('nom') nom: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      sansSecours(req);
      const motif = exigerConfirmation(validerCorps('redemarrerServiceMaintenance', corps) as Partial<Confirmation>);
      const r = await idempotentPlateforme(
        this.config,
        req,
        'redemarrerServiceMaintenance',
        { ...(corps as object), nom },
        async (_c, x) => ({
          statut: 200,
          reponse: await redemarrerService(this.config.pool, reglages.redemarrage, x, nom, motif),
        }),
      );
      return envoyer(rep, r);
    }

    @Post('remediations/disjoncteur/actions/rearmer')
    @Plateforme('disjoncteur.lever')
    async rearmer(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      sansSecours(req);
      const n = validerCorps('rearmerDisjoncteurRemediation', corps) as Partial<Confirmation> & { region: string };
      exigerConfirmation(n);
      const r = await idempotentPlateforme(this.config, req, 'rearmerDisjoncteurRemediation', corps, async (_c, x) => {
        await rearmerDisjoncteur(this.config.pool, n.region, x.auteur, {
          horloge: () => this.maintenant(),
          emettre: (niveau, m, champs) => this.config.journal?.(niveau === 'critique' ? 'erreur' : 'alerte', m, champs),
        });
        return { statut: 200, reponse: { region: n.region, etat: 'FERME' } };
      });
      return envoyer(rep, r);
    }

    @Get('maintenance/diagnostic')
    @Plateforme('audit.exporter')
    async diagnostic(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Query() q: Record<string, unknown>,
    ): Promise<string> {
      const x = contextePlateforme(req);
      const mode = q['adressesPrivees'] ?? 'masquer';
      if (mode !== 'masquer' && mode !== 'conserver')
        throw new ErreurMetier('VALIDATION_FAILED', 400, 'adressesPrivees : masquer ou conserver');
      return envoyerDiagnostic(rep, await produireDiagnostic(this.config, x.auteur, x.adresse, mode === 'masquer'));
    }

    @Get('maintenance/propositions')
    @Plateforme('changement.lire')
    async propositions(): Promise<unknown> {
      const r = await this.config.pool.query<{
        id: string;
        changement_id: string;
        poste_ref: string;
        origine: string;
        diagnostic_empreinte: string | null;
        cree_le: Date;
        titre: string;
        etat: string;
        cible: string;
      }>(
        `SELECT p.id, p.changement_id, p.poste_ref, p.origine, p.diagnostic_empreinte, p.cree_le, c.titre, c.etat, c.cible
           FROM propositions_poste p JOIN changements c ON c.id = p.changement_id ORDER BY p.id DESC LIMIT 200`,
      );
      return {
        elements: r.rows.map((l) => ({
          id: l.id,
          changementId: l.changement_id,
          jetonId: l.poste_ref,
          origine: l.origine,
          diagnosticEmpreinte: l.diagnostic_empreinte,
          creeLe: l.cree_le.toISOString(),
          titre: l.titre,
          etat: l.etat,
          cible: l.cible,
        })),
        suivant: null,
      };
    }

    @Get('maintenance/postes')
    @Plateforme('poste_amelioration.gerer')
    async postes(): Promise<unknown> {
      const l = await listerJetonsPoste(this.config.pool);
      return {
        elements: l.map((j) => ({
          id: j.id,
          nom: j.nom,
          portees: j.portees,
          creePar: j.creePar,
          creeLe: j.creeLe.toISOString(),
          expireLe: j.expireLe.toISOString(),
          revoqueLe: horodatage(j.revoqueLe),
          dernierUsage: horodatage(j.dernierUsage),
        })),
        suivant: null,
      };
    }

    @Post('maintenance/postes')
    @Plateforme('poste_amelioration.gerer')
    async creerPoste(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      sansSecours(req);
      const n = validerCorps('creerJetonPoste', corps) as Partial<Confirmation> & {
        nom: string;
        portees: string[];
        dureeHeures?: number;
      };
      exigerConfirmation(n);
      const r = await idempotentPlateforme(this.config, req, 'creerJetonPoste', corps, async (c, x) => {
        const { jeton, vue } = await creerJetonPoste(c, x, {
          nom: n.nom,
          portees: n.portees,
          ...(n.dureeHeures !== undefined ? { dureeHeures: n.dureeHeures } : {}),
        });
        // La valeur en clair n'est renvoyée qu'ici, une fois ; l'idempotence la masque dans la réponse conservée (ADM-12).
        return {
          statut: 201,
          reponse: {
            id: vue.id,
            nom: vue.nom,
            portees: vue.portees,
            expireLe: vue.expireLe.toISOString(),
            jeton,
          },
        };
      });
      return envoyer(rep, r, `/api/v1/maintenance/postes/${(r.reponse as { id: string }).id}`);
    }

    @Post('maintenance/postes/:jetonId/actions/revoquer')
    @Plateforme('poste_amelioration.gerer')
    async revoquerPoste(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('jetonId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      sansSecours(req);
      identifiant(id, 'POSTE_TOKEN_NOT_FOUND');
      exigerConfirmation(validerCorps('revoquerJetonPoste', corps) as Partial<Confirmation>);
      const r = await idempotentPlateforme(
        this.config,
        req,
        'revoquerJetonPoste',
        { ...(corps as object), id },
        async (c, x) => {
          const v = await revoquerJetonPoste(c, x, id);
          return { statut: 200, reponse: { id: v.id, nom: v.nom, revoqueLe: horodatage(v.revoqueLe) } };
        },
      );
      return envoyer(rep, r);
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Postes d'amélioration : authentification par jeton « pst_ » ; routes publiques pour le Garde (limitation par adresse),
  // le jeton est vérifié ICI et ne donne jamais accès à une route de plateforme.
  // ---------------------------------------------------------------------------------------------------------------
  const Publique = (): MethodDecorator => SetMetadata(PUBLIQUE, POLITIQUES.lecture);

  @Controller('api/v1/poste')
  class ControleurPoste {
    constructor(@Inject(o.CONFIG) private readonly config: ConfigApi) {}

    private maintenant(): Date {
      return (this.config.horloge ?? (() => new Date()))();
    }

    private async poste(req: Requete, portee: PorteePoste, action: string): Promise<PrincipalPoste> {
      const m = /^Bearer (\S{1,8192})$/.exec(req.headers.authorization ?? '')?.[1];
      if (m === undefined)
        throw new ErreurMetier('UNAUTHENTICATED', 401, 'jeton de poste requis (Authorization: Bearer)');
      const p = await authentifierJetonPoste(this.config.pool, m, this.maintenant());
      exigerPorteePoste(p, portee);
      // Chaque usage est journalisé (journal d'audit scellé) avec l'origine du poste.
      await transaction(this.config.pool, (c) =>
        auditer(c, {
          auteur: p.auteur,
          action: `poste.${action}`,
          ressource: `jeton-poste/${p.id}`,
          apres: { origine: ORIGINE_POSTE },
          adresse: req.ip,
        }),
      );
      return p;
    }

    @Get('jeton')
    @Publique()
    async jeton(@Req() req: Requete): Promise<unknown> {
      const m = /^Bearer (\S{1,8192})$/.exec(req.headers.authorization ?? '')?.[1];
      if (m === undefined)
        throw new ErreurMetier('UNAUTHENTICATED', 401, 'jeton de poste requis (Authorization: Bearer)');
      const p = await authentifierJetonPoste(this.config.pool, m, this.maintenant());
      return { id: p.id, nom: p.nom, portees: [...p.portees], origine: ORIGINE_POSTE };
    }

    @Get('etat')
    @Publique()
    async etat(@Req() req: Requete): Promise<unknown> {
      await this.poste(req, 'poste:lire', 'lecture_etat');
      return lireTableau(this.config.pool, versions(), this.maintenant());
    }

    @Get('diagnostic')
    @Publique()
    async diagnostic(@Req() req: Requete, @Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
      const p = await this.poste(req, 'poste:lire', 'lecture_diagnostic');
      // Un poste reçoit TOUJOURS le paquet sans adresse privée : il quitte la machine de production.
      return envoyerDiagnostic(rep, await produireDiagnostic(this.config, p.auteur, req.ip, true));
    }

    @Get('changements')
    @Publique()
    async changements(@Req() req: Requete): Promise<unknown> {
      await this.poste(req, 'poste:lire', 'lecture_changements');
      const l = await listerChangements(this.config.pool, { apres: null, etat: null, limite: 100 });
      return {
        elements: l.map((v) => ({
          id: v.id,
          titre: v.titre,
          cible: v.cible,
          etat: v.etat,
          risque: v.risque,
          urgent: v.urgent,
          demandeur: v.demandeur,
          creeLe: v.creeLe.toISOString(),
        })),
        suivant: null,
      };
    }

    @Post('propositions')
    @Publique()
    async proposer(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const poste = await this.poste(req, 'poste:proposer', 'proposition_deposee');
      const n = validerCorps('deposerPropositionPoste', corps) as {
        titre: string;
        description: string;
        cible: 'application' | 'parametre' | 'manifeste' | 'infrastructure';
        empreinte: string;
        diagnosticEmpreinte?: string;
      };
      const cle = req.headers['idempotency-key'] as string;
      const r = await executerUneFois(
        this.config.pool,
        { organisation: 'plateforme', principal: poste.auteur, operation: 'deposerPropositionPoste' },
        cle,
        corps,
        async (c: Client) => {
          const x: Contexte = {
            auteur: poste.auteur,
            correlation: req.souverain?.correlation ?? '',
            adresse: req.ip,
          };
          // Jamais urgente : une urgence se justifie et s'approuve par des humains (EXP-06) ; le poste ne la déclare pas.
          const changementId = await demanderChangement(c, x, {
            titre: n.titre,
            description: n.description,
            cible: n.cible,
            empreinte: n.empreinte,
          });
          const p = await c.query<{ id: string }>(
            `INSERT INTO propositions_poste (changement_id, poste_ref, diagnostic_empreinte) VALUES ($1, $2, $3) RETURNING id`,
            [changementId, poste.id, n.diagnosticEmpreinte ?? null],
          );
          await auditer(c, {
            auteur: poste.auteur,
            action: 'poste.proposition',
            ressource: `changement/${changementId}`,
            apres: { origine: ORIGINE_POSTE, etat: 'DEMANDEE', cible: n.cible, empreinte: n.empreinte },
            adresse: req.ip,
          });
          return {
            statut: 201,
            reponse: {
              id: p.rows[0]?.id ?? '',
              changementId,
              etat: 'DEMANDEE',
              origine: ORIGINE_POSTE,
              suite: 'approbation humaine distincte requise ; rien n’est appliqué',
            },
          };
        },
      );
      void rep.code(r.statut);
      if (r.rejoue) void rep.header('idempotent-replayed', 'true');
      void rep.header('location', `/api/v1/changes/${(r.reponse as { changementId: string }).changementId}`);
      return r.reponse;
    }
  }

  return [ControleurMaintenance, ControleurPoste];
}
