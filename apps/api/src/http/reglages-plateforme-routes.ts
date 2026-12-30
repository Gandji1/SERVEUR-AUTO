/**
 * P0-1 — routes des réglages de la plateforme modifiables à chaud (droit `plateforme.configurer`, super-administrateur
 * seulement, contracts/droits.yaml) : lecture de la liste fermée, modification avec verrouillage optimiste (409
 * CONFLICT_RETRY), historique en ajout seul, retour à une version antérieure. Chaque écriture porte Idempotency-Key, est
 * auditée (ADM-06) et validée par le schéma du réglage (domaine/reglages-plateforme.ts).
 *
 * Fabrique : comme derogations-routes.ts, le contrôleur reçoit les outils de serveur.ts ; serveur.ts n'est touché que pour
 * l'inscrire.
 */
import { Body, Controller, Get, Inject, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ErreurMetier } from '../domaine/erreurs.js';
import { serviceReglages } from '../domaine/reglages-plateforme.js';
import type { OutilsRoutes } from './derogations-routes.js';
import type { ConfigApi, Requete } from './serveur.js';
import { validerCorps } from './validation.js';

export interface ControleurReglages {
  readonly config: ConfigApi;
}

export function creerControleurReglages(o: OutilsRoutes): new (config: ConfigApi) => ControleurReglages {
  @Controller('api/v1')
  class ControleurReglagesPlateforme {
    constructor(@Inject(o.CONFIG) readonly config: ConfigApi) {}

    @Get('settings')
    @o.Plateforme('plateforme.configurer')
    async consulterReglages(): Promise<unknown> {
      return { elements: await serviceReglages(this.config.pool).lister(this.config.pool), suivant: null };
    }

    @Get('settings/:cle')
    @o.Plateforme('plateforme.configurer')
    async consulterReglage(@Param('cle') cle: string): Promise<unknown> {
      return serviceReglages(this.config.pool).consulter(this.config.pool, cle);
    }

    @Put('settings/:cle')
    @o.Plateforme('plateforme.configurer')
    async modifierReglage(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('cle') cle: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const service = serviceReglages(this.config.pool);
      service.defautDe(cle); // liste fermée : 422 SETTING_NOT_EDITABLE avant toute autre chose
      const n = validerCorps('modifierReglage', corps) as { valeur: unknown; version: number; motif: string };
      const r = await o.idempotentPlateforme(this.config, req, 'modifierReglage', corps, async (c, x) => ({
        statut: 200,
        reponse: await service.ecrire(c, x, {
          cle,
          valeur: n.valeur,
          versionAttendue: n.version,
          motif: n.motif,
        }),
      }));
      service.invalider();
      return o.envoyer(rep, r);
    }

    @Get('settings/:cle/historique')
    @o.Plateforme('plateforme.configurer')
    async consulterHistoriqueReglage(@Param('cle') cle: string, @Query() q: Record<string, unknown>): Promise<unknown> {
      const nombre = (v: unknown, defaut: number | undefined, min: number, max: number): number | undefined => {
        if (v === undefined) return defaut;
        const n = typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : NaN;
        if (!(n >= min && n <= max)) throw new ErreurMetier('VALIDATION_FAILED', 400, 'paramètre de requête invalide');
        return n;
      };
      const limite = nombre(q['limite'], 50, 1, 200) ?? 50;
      const avant = nombre(q['avant'], undefined, 1, 2_000_000_000);
      const h = await serviceReglages(this.config.pool).historique(this.config.pool, cle, limite, avant);
      return { elements: h.elements, suivant: h.suivant === null ? null : String(h.suivant) };
    }

    @Post('settings/:cle/actions/restaurer')
    @o.Plateforme('plateforme.configurer')
    async restaurerReglage(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('cle') cle: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const service = serviceReglages(this.config.pool);
      service.defautDe(cle);
      const n = validerCorps('restaurerReglage', corps) as { version: number; versionAttendue: number; motif: string };
      const r = await o.idempotentPlateforme(this.config, req, 'restaurerReglage', corps, async (c, x) => ({
        statut: 200,
        reponse: await service.restaurer(c, x, {
          cle,
          version: n.version,
          versionAttendue: n.versionAttendue,
          motif: n.motif,
        }),
      }));
      service.invalider();
      return o.envoyer(rep, r);
    }
  }
  return ControleurReglagesPlateforme;
}
