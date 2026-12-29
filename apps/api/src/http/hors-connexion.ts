/**
 * T4-07 — routes de la navigation hors connexion par site (APP-17, CLI-22 à CLI-24, CLI-30 ; E-16, E-23).
 *
 *   GET  /hors-connexion/sites/{nom}/politique   politique déclarée par le manifeste (niveau, routes, quota) — public
 *   GET  /hors-connexion/sites/{nom}/sw.js       service worker de la plateforme, généré pour ce site — public ; 404 si `aucun`
 *   GET  /hors-connexion/client.js               bibliothèque du client (file, état, synchronisation) — public
 *   POST /hors-connexion/sites/{nom}/actions     UNE écriture différée ; `Idempotency-Key` = clé tirée par le client
 *   GET  /hors-connexion/sites/{nom}/document    lecture d'un document (version à rendre comme `base`)
 *
 * La passerelle relaie `/_souverain/…` du site vers ces routes (docs/exploitation/hors-connexion.md) : le service worker
 * et la file vivent ainsi sur l'origine du site (E-01), jamais sur celle de la plateforme.
 * Droits : POST = portée `applications:ecrire`, GET document = `applications:lire`, cloisonnés par organisation (un site
 * d'une autre organisation est introuvable, 404). Ni politique ni service worker ne contiennent de donnée d'un locataire
 * autre que ce qu'il a déclaré dans son manifeste.
 */
import { Controller, Get, HttpCode, Inject, Param, Post, Query, Req, Res, SetMetadata, Body } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { genererClientHorsConnexion, genererEnregistrementAuto, genererServiceWorker } from '@souverainnet/contracts';
import { ErreurMetier } from '../domaine/erreurs.js';
import { lireDocumentSite, lireSite, recevoirAction, type SiteHorsConnexion } from '../domaine/hors-connexion.js';
import type { Portee, PrincipalJeton } from '../domaine/jetons-api.js';
import type { Contexte } from '../domaine/organisations.js';
import type { Politique } from './debit.js';
import type { ConfigApi, Requete } from './serveur.js';

/** Lecture publique : le service worker et la politique sont demandés à chaque ouverture d'un site. */
export const POLITIQUE_HORS_CONNEXION: Politique = { nom: 'hors-connexion', capacite: 600, parSeconde: 200 };
const PUBLIQUE = 'souverain:publique';
const Publique = (p: Politique): MethodDecorator => SetMetadata(PUBLIQUE, p);

export interface OutilsHorsConnexion {
  readonly CONFIG: symbol;
  readonly Exige: (p: Portee) => MethodDecorator;
  readonly contexteDe: (r: Requete) => Contexte & { principal: PrincipalJeton };
}

export function creerControleurHorsConnexion(o: OutilsHorsConnexion): new (config: ConfigApi) => object {
  @Controller('api/v1/hors-connexion')
  class ControleurHorsConnexion {
    constructor(@Inject(o.CONFIG) private readonly config: ConfigApi) {}

    private async site(nom: string): Promise<SiteHorsConnexion> {
      const s = await lireSite(this.config.pool, nom);
      if (s === null) throw new ErreurMetier('NAME_NOT_SERVED', 404, 'ce nom n’est pas servi');
      return s;
    }

    private async siteDe(
      req: Requete,
      nom: string,
    ): Promise<{ site: SiteHorsConnexion; x: Contexte & { principal: PrincipalJeton } }> {
      const x = o.contexteDe(req);
      const site = await this.site(nom);
      // Cloisonnement : le site d'une autre organisation est introuvable, pas interdit.
      if (site.organisationId !== x.principal.organisationId)
        throw new ErreurMetier('NAME_NOT_SERVED', 404, 'ce nom n’est pas servi');
      return { site, x };
    }

    @Get('sites/:nom/politique')
    @Publique(POLITIQUE_HORS_CONNEXION)
    async politique(@Param('nom') nom: string, @Res({ passthrough: true }) rep: FastifyReply): Promise<unknown> {
      const s = await this.site(nom);
      void rep.header('cache-control', 'no-cache').header('x-content-type-options', 'nosniff');
      return s.politique;
    }

    @Get('sites/:nom/sw.js')
    @Publique(POLITIQUE_HORS_CONNEXION)
    async serviceWorker(@Param('nom') nom: string, @Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
      const s = await this.site(nom);
      // CLI-23 : un site qui n'a rien déclaré (niveau `aucun`) n'a pas de service worker, donc rien en cache.
      if (s.politique.niveau === 'aucun')
        throw new ErreurMetier('OFFLINE_NOT_DECLARED', 404, 'ce site ne déclare pas de mode hors connexion');
      void rep
        .header('content-type', 'text/javascript; charset=utf-8')
        .header('cache-control', 'no-cache')
        .header('service-worker-allowed', '/')
        // La politique de contenu d'un service worker est celle de SON script : celle de l'API (`default-src 'none'`)
        // lui interdirait toute requête. Il ne joint que sa propre origine (prouvé sur Chromium).
        .header('content-security-policy', "default-src 'none'; connect-src 'self'")
        .header('x-content-type-options', 'nosniff');
      return genererServiceWorker(s.politique);
    }

    @Get('client.js')
    @Publique(POLITIQUE_HORS_CONNEXION)
    client(@Res({ passthrough: true }) rep: FastifyReply): string {
      void rep
        .header('content-type', 'text/javascript; charset=utf-8')
        .header('cache-control', 'public, max-age=300')
        .header('x-content-type-options', 'nosniff');
      return genererClientHorsConnexion();
    }

    /** Enregistrement automatique : balise ajoutée par la plateforme aux pages du site (hors-connexion-injection.ts). */
    @Get('auto.js')
    @Publique(POLITIQUE_HORS_CONNEXION)
    auto(@Res({ passthrough: true }) rep: FastifyReply): string {
      void rep
        .header('content-type', 'text/javascript; charset=utf-8')
        .header('cache-control', 'public, max-age=300')
        .header('x-content-type-options', 'nosniff');
      return genererEnregistrementAuto();
    }

    @Post('sites/:nom/actions')
    @HttpCode(200)
    @o.Exige('applications:ecrire')
    async action(@Req() req: Requete, @Param('nom') nom: string, @Body() corps: unknown): Promise<unknown> {
      const { site, x } = await this.siteDe(req, nom);
      // La clé d'idempotence est celle que le client a tirée AVANT d'envoyer (Garde : UUID obligatoire sur toute écriture).
      const cle = String(req.headers['idempotency-key']);
      return recevoirAction(
        this.config.pool,
        x,
        site,
        x.principal.id,
        cle,
        corps,
        (this.config.horloge ?? (() => new Date()))(),
      );
    }

    @Get('sites/:nom/document')
    @o.Exige('applications:lire')
    async document(
      @Req() req: Requete,
      @Param('nom') nom: string,
      @Query('cle') cle: string | undefined,
    ): Promise<unknown> {
      const { site } = await this.siteDe(req, nom);
      if (typeof cle !== 'string' || !/^[A-Za-z0-9._~:@/-]{1,200}$/.test(cle))
        throw new ErreurMetier('VALIDATION_FAILED', 400, 'clé de document invalide');
      const d = await lireDocumentSite(this.config.pool, site.applicationId, cle);
      if (d === null) throw new ErreurMetier('NOT_FOUND', 404, 'document introuvable');
      return d;
    }
  }
  return ControleurHorsConnexion;
}
