/**
 * T5-01 — routes du proxy de sortie (SVC-11) et du socle des services transverses (SVC-12, SVC-13).
 *
 *   GET  /egress/rules                              règles de sortie (sortie.lire)
 *   GET  /egress/rules/{regleId}                    une règle (sortie.lire)
 *   POST /egress/rules/{regleId}/actions/{action}   approuver, refuser, révoquer (sortie.approuver)
 *   GET  /egress/journal                            tout sortant, autorisé ou refusé (sortie.lire)
 *   GET  /services                                  catalogue et état par région (noeud.lire)
 *   POST /services                                  désigne l'application d'un service (region.gerer)
 *   POST /services/{code}/tests                     résultat des essais du service (region.gerer)
 *   POST /services/{code}/actions/{action}          activer, désactiver (region.gerer)
 *
 * Routes de la PLATEFORME seulement (comptes OIDC, droits de contracts/droits.yaml relus à chaque requête) : la demande
 * d'un locataire est sa déclaration au manifeste (spec.network.egress), alignée par le réconciliateur du proxy.
 * Contrôleur fabriqué à partir du jeton de configuration de serveur.ts (qui n'est touché que pour l'inscrire) ; les
 * clés de métadonnées sont celles de la garde de serveur.ts (un test éprouve l'inventaire et le droit de chaque route).
 */
import { Body, Controller, Get, Inject, Param, Post, Query, Req, Res, SetMetadata } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ErreurMetier } from '../domaine/erreurs.js';
import type { Contexte } from '../domaine/organisations.js';
import {
  ACTIONS_REGLE,
  deciderRegle,
  lireRegleSortie,
  listerJournalSortie,
  listerRegles,
  type ActionRegle,
  type EntreeJournalSortie,
  type RegleSortie,
} from '../domaine/sorties.js';
import {
  activerService,
  desactiverService,
  enregistrerEssais,
  enregistrerService,
  listerServices,
  type ContexteServices,
  type ModalitesBridge,
  type ServiceTransverse,
  type VueService,
} from '../domaine/services-transverses.js';
import { executerUneFois } from '../donnees/idempotence.js';
import type { Client } from '../donnees/base.js';
import { construirePage, filtres, horodatage, lirePage } from './pagination.js';
import type { ConfigApi, PrincipalPlateforme, Requete } from './serveur.js';
import { validerCorps } from './validation.js';

const PLATEFORME = 'souverain:plateforme';
const Plateforme =
  (action: string): MethodDecorator =>
  (cible, cle, descripteur) => {
    SetMetadata(PLATEFORME, action)(cible, cle, descripteur);
    SetMetadata('souverain:conditions-gerees', [])(cible, cle, descripteur);
    SetMetadata('souverain:propre', false)(cible, cle, descripteur);
  };

const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const identifiant = (id: string, code: string): string => {
  if (!UUID7.test(id)) throw new ErreurMetier(code, 404, 'ressource introuvable');
  return id;
};

const enRegle = (r: RegleSortie): Record<string, unknown> => ({
  id: r.id,
  applicationId: r.applicationId,
  hote: r.hote,
  port: r.port,
  motif: r.motif,
  etat: r.etat,
  demandeLe: horodatage(r.demandeLe),
  ...(r.decidePar !== null ? { decidePar: r.decidePar } : {}),
  ...(r.decideLe !== null ? { decideLe: horodatage(r.decideLe) } : {}),
  ...(r.motifDecision !== null ? { motifDecision: r.motifDecision } : {}),
  ...(r.expireLe !== null ? { expireLe: horodatage(r.expireLe) } : {}),
  quotaRequetesHeure: r.quotaRequetesHeure,
  quotaOctetsJour: r.quotaOctetsJour,
  ...(r.portProxy !== null ? { portProxy: r.portProxy } : {}),
});

const enJournal = (e: EntreeJournalSortie): Record<string, unknown> => ({
  id: e.id,
  instant: horodatage(e.instant),
  ...(e.applicationId !== null ? { applicationId: e.applicationId } : {}),
  hote: e.hote,
  ...(e.port !== null ? { port: e.port } : {}),
  methode: e.methode,
  decision: e.decision,
  ...(e.motif !== null ? { motif: e.motif } : {}),
  octetsEnvoyes: e.octetsEnvoyes,
  octetsRecus: e.octetsRecus,
  region: e.region,
});

const enService = (s: ServiceTransverse): Record<string, unknown> => ({
  code: s.code,
  region: s.region,
  applicationId: s.applicationId,
  etat: s.etat,
  ...(s.resultatTests !== null ? { resultatTests: s.resultatTests } : {}),
  ...(s.testsLe !== null ? { testsLe: horodatage(s.testsLe) } : {}),
  ...(s.testsReference !== null ? { testsReference: s.testsReference } : {}),
  ...(s.testsEmpreinte !== null ? { testsEmpreinte: s.testsEmpreinte } : {}),
  testsCouverts: s.testsCouverts,
  ...(s.activeLe !== null ? { activeLe: horodatage(s.activeLe) } : {}),
  ...(s.desactiveLe !== null ? { desactiveLe: horodatage(s.desactiveLe) } : {}),
});

const enVue = (v: VueService): Record<string, unknown> => ({
  code: v.code,
  titre: v.titre,
  ticket: v.ticket,
  essaisRequis: v.essaisRequis,
  etat: v.etat,
  ...(v.service !== undefined ? { service: enService(v.service) } : {}),
});

export interface OptionsServicesTransverses {
  readonly CONFIG: symbol;
  /**
   * Modalités du Bridge fournies par le MOA (D33). Absentes par défaut ; serveur.ts n'en passe aucune : le Bridge
   * reste refusé (échec fermé). Point d'extension pour le chargeur signé qu'un ticket ultérieur ajoutera.
   */
  readonly modalitesBridge?: ModalitesBridge;
}

export function creerControleurServicesTransverses(o: OptionsServicesTransverses): new (config: ConfigApi) => object {
  @Controller('api/v1')
  class ControleurServicesTransverses {
    constructor(@Inject(o.CONFIG) readonly config: ConfigApi) {}

    private plateforme(req: Requete): Contexte & { plateforme: PrincipalPlateforme } {
      const p = req.souverain?.plateforme;
      if (p === undefined) throw new ErreurMetier('UNAUTHENTICATED', 401, 'authentification requise');
      return {
        auteur: `oidc:${p.sujet}`,
        correlation: req.souverain?.correlation ?? '',
        adresse: req.ip,
        plateforme: p,
      };
    }

    private ecrire<T>(
      req: Requete,
      operation: string,
      corps: unknown,
      travail: (c: Client, x: Contexte) => Promise<{ statut: number; reponse: T }>,
    ): Promise<{ statut: number; reponse: T; rejoue: boolean }> {
      const x = this.plateforme(req);
      return executerUneFois(
        this.config.pool,
        { organisation: 'plateforme', principal: `oidc:${x.plateforme.sujet}`, operation },
        req.headers['idempotency-key'] as string,
        { params: req.params, corps },
        (c) => travail(c, x),
      );
    }

    private envoyer(rep: FastifyReply, r: { statut: number; reponse: unknown; rejoue: boolean }): unknown {
      void rep.code(r.statut);
      if (r.rejoue) void rep.header('idempotent-replayed', 'true');
      return r.reponse;
    }

    private async contexteServices(): Promise<ContexteServices> {
      const r = await this.config.pool.query<{ region: string }>('SELECT region_locale() AS region');
      return {
        region: r.rows[0]?.region ?? '',
        ...(o.modalitesBridge !== undefined ? { modalitesBridge: o.modalitesBridge } : {}),
      };
    }

    // ── SVC-11 : règles de sortie et journal ───────────────────────────────────────────────────────────

    @Get('egress/rules')
    @Plateforme('sortie.lire')
    async listerReglesSortie(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
      const x = this.plateforme(req);
      const tri = 'listerReglesSortie:id';
      const d = lirePage(
        q,
        {
          etat: filtres.parmi('DEMANDEE', 'APPROUVEE', 'REFUSEE', 'REVOQUEE'),
          applicationId: filtres.uuid(),
        },
        this.config.curseurs,
        x.auteur,
        tri,
      );
      const l = await listerRegles(this.config.pool, {
        ...(d.filtre['etat'] !== undefined ? { etat: String(d.filtre['etat']) as RegleSortie['etat'] } : {}),
        ...(d.filtre['applicationId'] !== undefined ? { applicationId: String(d.filtre['applicationId']) } : {}),
        ...(d.position?.[0] !== undefined ? { apres: String(d.position[0]) } : {}),
        limite: d.limite + 1,
      });
      return construirePage(l, d, this.config.curseurs, x.auteur, tri, (r) => [r.id], enRegle);
    }

    @Get('egress/rules/:regleId')
    @Plateforme('sortie.lire')
    async lireReglesSortie(@Param('regleId') id: string): Promise<unknown> {
      return enRegle(await lireRegleSortie(this.config.pool, identifiant(id, 'EGRESS_RULE_NOT_FOUND')));
    }

    /** SVC-11 : la demande est approuvée par un opérateur (droit sortie.approuver : super-administrateur, opérateur). */
    @Post('egress/rules/:regleId/actions/:action')
    @Plateforme('sortie.approuver')
    async agirSurRegleSortie(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('regleId') id: string,
      @Param('action') action: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      identifiant(id, 'EGRESS_RULE_NOT_FOUND');
      if (!(ACTIONS_REGLE as readonly string[]).includes(action))
        throw new ErreurMetier('ACTION_UNKNOWN', 404, `action inconnue : ${action.slice(0, 40)}`);
      const p = validerCorps('agirSurRegleSortie', corps ?? {}) as {
        motif?: string;
        dureeJours?: number;
        quotaRequetesHeure?: number;
        quotaOctetsJour?: number;
      };
      const r = await this.ecrire(req, 'agirSurRegleSortie', corps ?? {}, async (c, x) => ({
        statut: 200,
        reponse: enRegle(await deciderRegle(c, x, id, action as ActionRegle, p)),
      }));
      return this.envoyer(rep, r);
    }

    @Get('egress/journal')
    @Plateforme('sortie.lire')
    async listerJournalSorties(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
      const x = this.plateforme(req);
      const tri = 'listerJournalSorties:id';
      const d = lirePage(
        q,
        { applicationId: filtres.uuid(), decision: filtres.parmi('AUTORISEE', 'REFUSEE') },
        this.config.curseurs,
        x.auteur,
        tri,
      );
      const l = await listerJournalSortie(this.config.pool, {
        ...(d.filtre['applicationId'] !== undefined ? { applicationId: String(d.filtre['applicationId']) } : {}),
        ...(d.filtre['decision'] !== undefined
          ? { decision: String(d.filtre['decision']) as EntreeJournalSortie['decision'] }
          : {}),
        ...(d.position?.[0] !== undefined ? { avant: String(d.position[0]) } : {}),
        limite: d.limite + 1,
      });
      return construirePage(l, d, this.config.curseurs, x.auteur, tri, (e) => [e.id], enJournal);
    }

    // ── SVC-12, SVC-13 : services transverses ──────────────────────────────────────────────────────────

    @Get('services')
    @Plateforme('noeud.lire')
    async listerServicesTransverses(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
      this.plateforme(req);
      for (const nom of Object.keys(q))
        if (nom !== 'curseur' && nom !== 'limite')
          throw new ErreurMetier('FILTER_UNKNOWN', 400, `filtre non pris en charge : ${nom.slice(0, 64)}`);
      const { region } = await this.contexteServices();
      // Le catalogue est borné (une dizaine de services) : une seule page, jamais de curseur suivant.
      return { elements: (await listerServices(this.config.pool, region)).map(enVue), suivant: null };
    }

    @Post('services')
    @Plateforme('region.gerer')
    async enregistrerServiceTransverse(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('enregistrerServiceTransverse', corps) as { code: string; applicationId: string };
      identifiant(n.applicationId, 'APPLICATION_NOT_FOUND');
      const ctx = await this.contexteServices();
      const r = await this.ecrire(req, 'enregistrerServiceTransverse', corps, async (c, x) => ({
        statut: 201,
        reponse: enService(
          await enregistrerService(c, x, ctx, { code: n.code, region: ctx.region, applicationId: n.applicationId }),
        ),
      }));
      return this.envoyer(rep, r);
    }

    @Post('services/:code/tests')
    @Plateforme('region.gerer')
    async enregistrerEssaisService(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('code') code: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('enregistrerEssaisService', corps) as {
        resultat: 'REUSSI' | 'ECHEC';
        couverts: string[];
        reference: string;
        empreinte: string;
      };
      const ctx = await this.contexteServices();
      const r = await this.ecrire(req, 'enregistrerEssaisService', corps, async (c, x) => ({
        statut: 200,
        reponse: enService(await enregistrerEssais(c, x, ctx, { code, region: ctx.region, rapport: n })),
      }));
      return this.envoyer(rep, r);
    }

    @Post('services/:code/actions/:action')
    @Plateforme('region.gerer')
    async agirSurServiceTransverse(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('code') code: string,
      @Param('action') action: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      if (action !== 'activer' && action !== 'desactiver')
        throw new ErreurMetier('ACTION_UNKNOWN', 404, `action inconnue : ${action.slice(0, 40)}`);
      const n = validerCorps('agirSurServiceTransverse', corps ?? {}) as { motif?: string };
      const ctx = await this.contexteServices();
      const r = await this.ecrire(req, 'agirSurServiceTransverse', corps ?? {}, async (c, x) => ({
        statut: 200,
        reponse: enService(
          action === 'activer'
            ? await activerService(c, x, ctx, { code, region: ctx.region })
            : await desactiverService(c, x, ctx, {
                code,
                region: ctx.region,
                ...(n.motif !== undefined ? { motif: n.motif } : {}),
              }),
        ),
      }));
      return this.envoyer(rep, r);
    }
  }
  return ControleurServicesTransverses;
}
