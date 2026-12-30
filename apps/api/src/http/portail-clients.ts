/**
 * D32, FIN-01, ADM-05 — routes du PORTAIL DES CLIENTS (inscription ouverte, docs/exploitation/portail-clients.md) :
 *
 *   GET  /moi                                        organisation, rôle et portées de la session (ou du jeton) courante
 *   POST /organizations/{id}/actions/renommer        le client renomme SON organisation (nom proposé à l'inscription)
 *   GET  /tarifs                                     tarifs en vigueur, lecture seule, SANS authentification (avant l'inscription)
 *   POST /portail/deconnexion                        révoque la session du client, efface le témoin
 *
 * Aucune de ces routes n'est une route de plateforme : toutes se servent d'une session de client ou d'un jeton d'API, cloisonnés
 * par organisation (`memeOrganisation`). La session d'un client ne donne jamais un droit de plateforme (guard de serveur.ts).
 * Fabrique : le contrôleur reçoit les outils de serveur.ts, qui l'importe ; serveur.ts n'est touché que pour l'inscrire.
 */
import { Body, Controller, Get, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ErreurMetier } from '../domaine/erreurs.js';
import type { Portee, PrincipalJeton } from '../domaine/jetons-api.js';
import { tarifsPublics } from '../domaine/tarifs-publics.js';
import type { Contexte } from '../domaine/organisations.js';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { effacerTemoin, lireTemoin, revoquerSessionParTemoin, TEMOIN_LOCATAIRE } from '../domaine/sessions.js';
import type { Politique } from './debit.js';
import { horodatage } from './pagination.js';
import type { ConfigApi, Requete } from './serveur.js';
import { validerCorps } from './validation.js';

export interface OutilsPortail {
  readonly CONFIG: symbol;
  readonly Exige: (p: Portee) => MethodDecorator;
  readonly Publique: (p: Politique) => MethodDecorator;
  readonly anonyme: Politique;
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
}

export function creerControleurPortail(o: OutilsPortail): new (config: ConfigApi) => object {
  @Controller('api/v1')
  class ControleurPortail {
    constructor(@Inject(o.CONFIG) private readonly config: ConfigApi) {}

    /** Organisation du principal (jamais une autre) : l'écran du portail n'a pas besoin de connaître son identifiant. */
    @Get('moi')
    @o.Exige('organisations:lire')
    async moi(@Req() req: Requete): Promise<unknown> {
      const { principal } = o.contexteDe(req);
      const r = await this.config.pool.query<{
        id: string;
        nom: string;
        identifiant: string;
        etat: string;
        quotas: unknown;
        cree_le: Date;
      }>(
        'SELECT id, nom, identifiant, etat, quotas, cree_le FROM organisations WHERE id = $1 AND supprime_le IS NULL',
        [principal.organisationId],
      );
      const l = r.rows[0];
      if (l === undefined) throw new ErreurMetier('NOT_FOUND', 404, 'ressource introuvable');
      return {
        organisation: {
          id: l.id,
          nom: l.nom,
          identifiant: l.identifiant,
          etat: l.etat,
          quotas: l.quotas,
          creeLe: horodatage(l.cree_le),
        },
        portees: [...principal.portees].sort(),
        parSession:
          this.config.connexionLocataires !== undefined &&
          lireTemoin(req.headers.cookie, TEMOIN_LOCATAIRE) !== undefined,
      };
    }

    @Post('organizations/:organisationId/actions/renommer')
    @o.Exige('organisations:ecrire')
    async renommer(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('organisationId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      o.memeOrganisation(o.contexteDe(req), id);
      const n = validerCorps('renommerOrganisation', corps) as { nom: string };
      const nom = n.nom.trim();
      if (nom.length < 2) throw new ErreurMetier('VALIDATION_FAILED', 400, 'nom : 2 à 200 caractères');
      const r = await o.idempotent(this.config, req, 'renommerOrganisation', corps, async (c, x) => {
        const avant = await c.query<{ nom: string; version: string }>(
          'SELECT nom, version FROM organisations WHERE id = $1 AND supprime_le IS NULL FOR UPDATE',
          [id],
        );
        const a = avant.rows[0];
        if (a === undefined) throw new ErreurMetier('ORGANIZATION_NOT_FOUND', 404, 'organisation introuvable');
        const m = await c.query<{ version: string }>(
          'UPDATE organisations SET nom = $2, version = version + 1 WHERE id = $1 RETURNING version',
          [id, nom],
        );
        await enregistrerEvenement(c, {
          agregatType: 'organisation',
          agregatId: id,
          version: Number(m.rows[0]?.version),
          type: 'organisation.renommee',
          donnees: { nom },
          correlation: x.correlation,
          organisationId: id,
        });
        await auditer(c, {
          auteur: x.auteur,
          action: 'organisation.renommer',
          ressource: `organisation/${id}`,
          avant: { nom: a.nom },
          apres: { nom },
          ...(x.adresse ? { adresse: x.adresse } : {}),
        });
        return { statut: 200, reponse: { id, nom } };
      });
      return o.envoyer(rep, r);
    }

    /**
     * FIN-01 : tarifs en vigueur, publics (le client les voit AVANT de créer son compte). Lecture seule ; aucun coût interne ;
     * une classe sans plan en vigueur est dite telle, sans montant inventé. Limitée en débit par adresse.
     */
    @Get('tarifs')
    @o.Publique(o.anonyme)
    async tarifs(@Res({ passthrough: true }) rep: FastifyReply): Promise<unknown> {
      void rep.header('cache-control', 'no-store');
      return tarifsPublics(this.config.pool, (this.config.horloge ?? (() => new Date()))());
    }

    /** Déconnexion du portail : la session est révoquée (définitivement) et le témoin effacé. */
    @Post('portail/deconnexion')
    @o.Exige('organisations:lire')
    async deconnecter(@Req() req: Requete, @Res({ passthrough: true }) rep: FastifyReply): Promise<unknown> {
      const x = o.contexteDe(req);
      const c = this.config.connexionLocataires;
      const temoin = lireTemoin(req.headers.cookie, TEMOIN_LOCATAIRE);
      if (c === undefined || temoin === undefined)
        throw new ErreurMetier('NOT_FOUND', 404, 'aucune session de portail à fermer');
      await revoquerSessionParTemoin(this.config.pool, temoin, 'locataires', x.auteur, req.ip);
      void rep.code(200).header('set-cookie', effacerTemoin(TEMOIN_LOCATAIRE)).header('cache-control', 'no-store');
      const q = new URLSearchParams({ client_id: c.client, post_logout_redirect_uri: `${c.origine}/` });
      return { finSession: `${c.issuer}/protocol/openid-connect/logout?${q.toString()}` };
    }
  }
  return ControleurPortail;
}
