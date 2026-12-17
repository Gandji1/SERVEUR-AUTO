/**
 * SEC-10 — route HTTP d'approbation d'une dérogation du pare-feu applicatif (droit `derogation.approuver`,
 * contracts/droits.yaml : super_administrateur, condition `approbation_distincte`).
 *
 * L'identité de l'approbateur est CELLE DU PRINCIPAL AUTHENTIFIÉ de la requête (`plateforme.utilisateurId`, tiré du jeton
 * Keycloak ou de la session, puis du compte en base), jamais d'un champ du corps ni d'un en-tête : la route n'accepte
 * aucun corps. La base (migration 0040) recontrôle compte actif, rôle, distinction et plafond de durée, mais elle ne lie
 * pas p_approbateur à une authentification : voir infra/passerelle/README.md.
 *
 * Fabrique : le contrôleur est construit à partir des outils de serveur.ts (décorateur de garde, idempotence), qui
 * l'importe : aucun import circulaire d'exécution, et serveur.ts n'est touché que pour l'inscrire.
 */
import { Body, Controller, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Condition } from '@souverainnet/contracts';
import type { FastifyReply } from 'fastify';
import { approuverDerogation } from '../domaine/derogations.js';
import { ErreurMetier } from '../domaine/erreurs.js';
import type { Contexte } from '../domaine/organisations.js';
import type { Client } from '../donnees/base.js';
import type { ConfigApi, PrincipalPlateforme, Requete } from './serveur.js';
import { validerCorps } from './validation.js';

/** Outils de serveur.ts dont la route a besoin (injectés par serveur.ts lui-même). */
export interface OutilsRoutes {
  readonly CONFIG: symbol;
  readonly Plateforme: (action: string, gerees?: readonly Condition[], propre?: boolean) => MethodDecorator;
  readonly identifiant: (id: string, code?: string) => string;
  readonly envoyer: (
    rep: FastifyReply,
    r: { statut: number; reponse: unknown; rejoue: boolean },
    location?: string,
  ) => unknown;
  readonly idempotentPlateforme: <T>(
    config: ConfigApi,
    req: Requete,
    operation: string,
    corps: unknown,
    travail: (c: Client, x: Contexte & { plateforme: PrincipalPlateforme }) => Promise<{ statut: number; reponse: T }>,
  ) => Promise<{ statut: number; reponse: T; rejoue: boolean }>;
}

const CODES_PG_REFUS = new Set(['23514', '23505']);

export interface ControleurApprobation {
  readonly config: ConfigApi;
  approuver(req: Requete, rep: FastifyReply, demandeId: string, corps: unknown): Promise<unknown>;
}

export function creerControleurDerogations(o: OutilsRoutes): new (config: ConfigApi) => ControleurApprobation {
  @Controller('api/v1')
  class ControleurDerogations {
    constructor(@Inject(o.CONFIG) readonly config: ConfigApi) {}

    @Post('waf-derogations/:demandeId/actions/approuver')
    @o.Plateforme('derogation.approuver', ['approbation_distincte'])
    async approuver(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('demandeId') demandeId: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      o.identifiant(demandeId, 'DEROGATION_REQUEST_NOT_FOUND');
      // Aucun corps : l'approbateur n'est jamais désigné par l'appelant.
      validerCorps('approuverDerogation', corps);
      const r = await o.idempotentPlateforme(this.config, req, 'approuverDerogation', corps, async (c, x) => {
        const d = await c.query<{ demandeur_id: string }>(
          'SELECT demandeur_id FROM demandes_derogation WHERE id = $1',
          [demandeId],
        );
        const demande = d.rows[0];
        if (demande === undefined)
          throw new ErreurMetier('DEROGATION_REQUEST_NOT_FOUND', 404, 'demande de dérogation introuvable');
        const approbateur = x.plateforme.utilisateurId;
        if (demande.demandeur_id === approbateur)
          throw new ErreurMetier(
            'APPROVAL_REQUIRED',
            403,
            'l’approbation doit venir d’un autre compte que celui du demandeur',
          );
        try {
          const derogationId = await approuverDerogation(c, { ...x, utilisateurId: approbateur }, demandeId);
          return { statut: 201, reponse: { demandeId, derogationId } };
        } catch (e) {
          // La base refuse (plafond non posé, durée au-delà du plafond, rôle, demande déjà approuvée) : 409 explicite.
          if (e instanceof Error && CODES_PG_REFUS.has((e as { code?: string }).code ?? ''))
            throw new ErreurMetier('DEROGATION_REFUSED', 409, e.message);
          throw e;
        }
      });
      return o.envoyer(rep, r);
    }
  }
  return ControleurDerogations;
}
