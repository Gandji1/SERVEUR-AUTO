/**
 * APP-03, APP-09, SEC-13, ADR-20 — routes HTTP du dépôt de l'archive d'un SITE STATIQUE (domaine/depots-archive-site.ts) :
 *
 *   POST /applications/archives                          demande d'URL présignée de dépôt (quarantaine), 201
 *   GET  /applications/archives/{archiveId}              état de la demande et du contrôle
 *   POST /applications/archives/{archiveId}/actions/verifier   contrôle (taille, structure, types, antivirus), 200
 *
 * La publication reste `POST /applications` (création) et l'action `mettre_a_jour` avec `source.archive` (mise à jour).
 * Droits : portées `applications:ecrire` (demande, contrôle) et `applications:lire` (état), cloisonnées par organisation
 * (une demande d'une autre organisation est introuvable, 404, aucune fuite d'existence) ; toute écriture porte une
 * Idempotency-Key (Garde) ; chaque demande et chaque contrôle est audité (ADM-06) ; limites de débit des autres routes.
 *
 * Fabrique : le contrôleur est construit à partir des outils de serveur.ts, qui l'importe (aucun import circulaire
 * d'exécution) ; serveur.ts n'est touché que pour l'inscrire.
 */
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ErreurMetier } from '../domaine/erreurs.js';
import type { PorteStatique } from '../domaine/applications.js';
import {
  demanderDepot,
  dureeDepotS,
  lireDepot,
  purgerDepots,
  urlDepot,
  verifierDepot,
  type VueDepot,
} from '../domaine/depots-archive-site.js';
import type { Portee, PrincipalJeton } from '../domaine/jetons-api.js';
import type { Contexte } from '../domaine/organisations.js';
import { LIMITES_ARCHIVE_DEFAUT } from '../domaine/source-deploiement.js';
import type { Client } from '../donnees/base.js';
import type { ConfigApi, Requete } from './serveur.js';
import { validerCorps } from './validation.js';

/** Outils de serveur.ts dont les routes ont besoin (injectés par serveur.ts lui-même). */
export interface OutilsSites {
  readonly CONFIG: symbol;
  readonly Exige: (p: Portee) => MethodDecorator;
  readonly contexteDe: (r: Requete) => Contexte & { principal: PrincipalJeton };
  readonly memeOrganisation: (x: { principal: PrincipalJeton }, organisationId: string) => void;
  readonly idempotent: <T>(
    config: ConfigApi,
    req: Requete,
    operation: string,
    corps: unknown,
    travail: (c: Client, x: Contexte & { principal: PrincipalJeton }) => Promise<{ statut: number; reponse: T }>,
  ) => Promise<{ statut: number; reponse: T; rejoue: boolean }>;
  readonly envoyer: (
    rep: FastifyReply,
    r: { statut: number; reponse: unknown; rejoue: boolean },
    location?: string,
  ) => unknown;
  readonly identifiant: (id: string, code?: string) => string;
}

export function creerControleurSitesStatiques(o: OutilsSites): new (config: ConfigApi) => object {
  @Controller('api/v1')
  class ControleurSitesStatiques {
    constructor(@Inject(o.CONFIG) private readonly config: ConfigApi) {}

    private statique(): PorteStatique {
      if (this.config.moteur === undefined)
        throw new ErreurMetier('DEPLOYMENT_ENGINE_NOT_CONFIGURED', 503, 'moteur de déploiement non configuré');
      const st = this.config.moteur.statique;
      if (st === undefined)
        throw new ErreurMetier(
          'STATIC_SERVING_NOT_DELIVERED',
          501,
          'APP-03 : le service statique mutualisé n’est pas configuré dans cette région (non vérifié)',
        );
      return st;
    }

    private maintenant(): Date {
      return (this.config.horloge ?? (() => new Date()))();
    }

    /** Demande d'URL présignée de dépôt de l'archive (quarantaine) ; l'URL n'est jamais conservée (ni journal, ni rejeu). */
    @Post('applications/archives')
    @o.Exige('applications:ecrire')
    async demander(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('demanderDepotArchiveSite', corps) as {
        organisationId: string;
        sha256: string;
        taille: number;
      };
      o.memeOrganisation(o.contexteDe(req), n.organisationId);
      const st = this.statique();
      if (st.acces === undefined)
        throw new ErreurMetier(
          'STATIC_UPLOAD_NOT_DELIVERED',
          501,
          'APP-03 : accès présigné à la quarantaine non configuré (non vérifié)',
        );
      const maintenant = this.maintenant();
      // Purge opportuniste : le registre et la quarantaine ne grossissent pas sans borne.
      await purgerDepots(this.config.pool, st, n.organisationId, maintenant).catch((e: unknown) => {
        this.config.journal?.('alerte', 'purge des dépôts d’archive impossible', {
          nom: e instanceof Error ? e.name : typeof e,
        });
      });
      const r = await o.idempotent(this.config, req, 'demanderDepotArchiveSite', corps, async (c, x) => ({
        statut: 201,
        reponse: await demanderDepot(c, x, {
          organisationId: n.organisationId,
          sha256: n.sha256,
          taille: n.taille,
          maintenant,
          expireS: dureeDepotS(st),
          tailleMax: (st.limites ?? LIMITES_ARCHIVE_DEFAUT).tailleMax,
        }),
      }));
      // La réponse conservée (24 h) ne contient AUCUNE URL : elle est signée ici, pour le temps restant de la demande.
      const url = urlDepot(st, r.reponse, maintenant);
      o.envoyer(rep, r, `/api/v1/applications/archives/${r.reponse.id}`);
      return { ...r.reponse, ...(url !== undefined ? { url } : {}) };
    }

    @Get('applications/archives/:archiveId')
    @o.Exige('applications:lire')
    async lire(@Req() req: Requete, @Param('archiveId') id: string): Promise<VueDepot> {
      const x = o.contexteDe(req);
      this.statique();
      return (await lireDepot(this.config.pool, x.principal.organisationId, o.identifiant(id), this.maintenant())).vue;
    }

    /** Contrôle l'archive déposée ; rejouable (une archive déjà refusée rend son refus à l'identique). */
    @Post('applications/archives/:archiveId/actions/verifier')
    @HttpCode(200)
    @o.Exige('applications:ecrire')
    async verifier(@Req() req: Requete, @Param('archiveId') id: string): Promise<VueDepot> {
      const x = o.contexteDe(req);
      const st = this.statique();
      return verifierDepot(this.config.pool, st, x, x.principal.organisationId, o.identifiant(id), this.maintenant());
    }
  }
  return ControleurSitesStatiques;
}
