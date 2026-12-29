/**
 * APP-03, APP-05, APP-06, SEC-13 — routes HTTP du DÉPÔT DE CODE ET DE BASE (domaine/depots-sources.ts) :
 *
 *   POST /depots-sources                              demande d'un dépôt multipartie (code ou base), 201
 *   GET  /depots-sources/{depotId}                    état, parts déjà déposées (reprise), inventaire, image construite
 *   POST /depots-sources/{depotId}/parts/urls         URL présignées des parts demandées (jamais conservées)
 *   POST /depots-sources/{depotId}/parts              déclaration des parts envoyées (taille, SHA-256)
 *   POST /depots-sources/{depotId}/actions/finaliser  assemblage des parts (refusé tant qu'une part manque)
 *   POST /depots-sources/{depotId}/actions/verifier   contrôle en flux (somme, structure, antivirus)
 *   POST /depots-sources/{depotId}/actions/abandonner annulation de l'envoi
 *   POST /depots-sources/{depotId}/actions/construire construction de l'image (BuildKit sans privilèges, ADR-55)
 *   POST /depots-sources/{depotId}/actions/deployer   déploiement chaîné de l'image construite (paire code + base), 202
 *   POST /depots-sources/{depotId}/actions/appliquer-base  import d'une base seule, liée au code en service
 *   GET  /applications/{applicationId}/paire          paire (code, base) en service et précédente
 *
 * Droits : `applications:ecrire` (tout ce qui écrit) et `applications:lire` ; cloisonnement par organisation (un dépôt d'une autre
 * organisation est introuvable, 404). Chaque écriture porte une Idempotency-Key, sauf la délivrance des URL de parts, qui ne change
 * aucun état et dont la réponse (URL signées) ne doit jamais être conservée. Chaque demande, vérification et construction est auditée.
 * Fabrique : serveur.ts n'est touché que pour l'inscrire.
 */
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { demanderMiseAJour, type DemandeMiseAJour } from '../domaine/applications.js';
import { avancerConstruction, type ResultatConstruction } from '../domaine/construction-sources.js';
import {
  abandonnerDepotSources,
  declarerParts,
  demanderDepotSources,
  finaliserDepotSources,
  lireDepotSources,
  lireLigneDepot,
  purgerDepotsSources,
  urlsDeParts,
  verifierDepotSources,
  type PartDeclaree,
  type PorteDepots,
  type UrlPart,
  type VueDepotSources,
} from '../domaine/depots-sources.js';
import { ErreurMetier } from '../domaine/erreurs.js';
import { appliquerChoixApplication } from '../domaine/hors-connexion-choix.js';
import { appliquerBase } from '../domaine/import-base.js';
import { LIMITES_ARCHIVE_DEFAUT } from '../domaine/source-deploiement.js';
import { paireActive, pairesDe, type Paire } from '../domaine/paire-code-base.js';
import type { ConfigDepotsSources } from '../infra/depots-sources-env.js';
import type { ConfigApi } from './serveur.js';
import type { OutilsSites } from './sites-statiques.js';
import { validerCorps } from './validation.js';

export type { ConfigDepotsSources };
type ConfigAvecDepots = ConfigApi & { readonly depotsSources?: ConfigDepotsSources };

export function creerControleurDepotsSources(o: OutilsSites): new (config: ConfigApi) => object {
  @Controller('api/v1')
  class ControleurDepotsSources {
    constructor(@Inject(o.CONFIG) private readonly config: ConfigApi) {}

    private cfg(): ConfigDepotsSources {
      const c = (this.config as ConfigAvecDepots).depotsSources;
      if (c === undefined)
        throw new ErreurMetier(
          'SOURCE_DEPOSIT_NOT_CONFIGURED',
          501,
          'APP-03 : le dépôt de code et de base n’est pas configuré dans cette région (SOUVERAIN_DEPOT_*, non vérifié)',
        );
      return c;
    }
    private porte(): PorteDepots {
      return this.cfg().depots;
    }
    private maintenant(): Date {
      return (this.config.horloge ?? (() => new Date()))();
    }
    /** Quota de disque de l'organisation : le sien, sinon celui du dépôt, sinon celui du moteur ; sans aucun, le plafond de la plateforme. */
    private async quota(organisationId: string): Promise<number> {
      const r = await this.config.pool.query<{ quotas: { disqueOctets?: unknown } | null }>(
        'SELECT quotas FROM organisations WHERE id = $1',
        [organisationId],
      );
      const q = r.rows[0]?.quotas?.disqueOctets;
      if (typeof q === 'number') return q;
      return (
        this.porte().reglages.quotaOrganisationOctets ??
        this.config.moteur?.quotas.disqueOctets ??
        LIMITES_ARCHIVE_DEFAUT.totalMax
      );
    }

    @Post('depots-sources')
    @o.Exige('applications:ecrire')
    async demander(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('demanderDepotSources', corps) as {
        organisationId: string;
        nature: 'code' | 'base';
        format: PaquetFormat;
        sha256: string;
        taille: number;
        limites?: { totalMax?: number; fichierMax?: number; fichiersMax?: number; rapportMax?: number };
        applicationId?: string;
      };
      o.memeOrganisation(o.contexteDe(req), n.organisationId);
      const p = this.porte();
      const maintenant = this.maintenant();
      // Purge opportuniste : la quarantaine ne grossit pas sans borne.
      await purgerDepotsSources(this.config.pool, p, n.organisationId, maintenant).catch((e: unknown) => {
        this.config.journal?.('alerte', 'purge des dépôts de sources impossible', {
          nom: e instanceof Error ? e.name : typeof e,
        });
      });
      const quotaOctets = await this.quota(n.organisationId);
      const r = await o.idempotent(this.config, req, 'demanderDepotSources', corps, async (c, x) => ({
        statut: 201,
        reponse: await demanderDepotSources(c, x, p, {
          organisationId: n.organisationId,
          nature: n.nature,
          format: n.format,
          sha256: n.sha256,
          taille: n.taille,
          ...(n.limites !== undefined ? { limites: n.limites } : {}),
          ...(n.applicationId !== undefined ? { applicationId: n.applicationId } : {}),
          maintenant,
          quotaOctets,
        }),
      }));
      o.envoyer(rep, r, `/api/v1/depots-sources/${r.reponse.id}`);
      return r.reponse;
    }

    @Get('depots-sources/:depotId')
    @o.Exige('applications:lire')
    async lire(@Req() req: Requete, @Param('depotId') id: string): Promise<VueDepotSources> {
      const x = o.contexteDe(req);
      return lireDepotSources(
        this.config.pool,
        this.porte(),
        x.principal.organisationId,
        o.identifiant(id),
        this.maintenant(),
      );
    }

    /** URL de parts : aucun état modifié, réponse jamais conservée (pas de rejeu d'URL signées). */
    @Post('depots-sources/:depotId/parts/urls')
    @HttpCode(200)
    @o.Exige('applications:ecrire')
    async urls(
      @Req() req: Requete,
      @Param('depotId') id: string,
      @Body() corps: unknown,
    ): Promise<{ parts: UrlPart[] }> {
      const n = validerCorps('urlsPartsDepotSources', corps) as { numeros: number[] };
      const x = o.contexteDe(req);
      return {
        parts: await urlsDeParts(
          this.config.pool,
          this.porte(),
          x.principal.organisationId,
          o.identifiant(id),
          n.numeros,
          this.maintenant(),
        ),
      };
    }

    @Post('depots-sources/:depotId/parts')
    @HttpCode(200)
    @o.Exige('applications:ecrire')
    async declarer(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('depotId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('declarerPartsDepotSources', corps) as { parts: PartDeclaree[] };
      const r = await o.idempotent(this.config, req, 'declarerPartsDepotSources', { id, corps }, async (_c, x) => ({
        statut: 200,
        reponse: await declarerParts(
          this.config.pool,
          this.porte(),
          x,
          x.principal.organisationId,
          o.identifiant(id),
          n.parts,
        ),
      }));
      o.envoyer(rep, r);
      return r.reponse;
    }

    private action(
      nom: 'finaliser' | 'verifier' | 'abandonner',
    ): (req: Requete, rep: FastifyReply, id: string) => Promise<unknown> {
      return async (req, rep, id) => {
        const r = await o.idempotent(this.config, req, `${nom}DepotSources`, { id }, async (_c, x) => {
          const f = {
            finaliser: finaliserDepotSources,
            verifier: verifierDepotSources,
            abandonner: abandonnerDepotSources,
          }[nom];
          return {
            statut: 200,
            reponse: await f(
              this.config.pool,
              this.porte(),
              x,
              x.principal.organisationId,
              o.identifiant(id),
              this.maintenant(),
            ),
          };
        });
        o.envoyer(rep, r);
        return r.reponse;
      };
    }

    @Post('depots-sources/:depotId/actions/finaliser')
    @HttpCode(200)
    @o.Exige('applications:ecrire')
    finaliser(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('depotId') id: string,
    ): Promise<unknown> {
      return this.action('finaliser')(req, rep, id);
    }
    @Post('depots-sources/:depotId/actions/verifier')
    @HttpCode(200)
    @o.Exige('applications:ecrire')
    verifier(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('depotId') id: string,
    ): Promise<unknown> {
      return this.action('verifier')(req, rep, id);
    }
    @Post('depots-sources/:depotId/actions/abandonner')
    @HttpCode(200)
    @o.Exige('applications:ecrire')
    abandonner(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('depotId') id: string,
    ): Promise<unknown> {
      return this.action('abandonner')(req, rep, id);
    }

    /** Construction : rejouable, fait avancer le Job (EN_COURS, A_PUBLIER, PRETE) ; un échec est un refus 422 explicite. */
    @Post('depots-sources/:depotId/actions/construire')
    @HttpCode(200)
    @o.Exige('applications:ecrire')
    async construire(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('depotId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('construireDepotSources', corps ?? {}) as {
        nomImage?: string;
        modele?: string;
        tentative?: number;
      };
      const cfg = this.cfg();
      const r = await o.idempotent(
        this.config,
        req,
        'construireDepotSources',
        { id, corps: corps ?? {} },
        async (_c, x) => {
          const res: ResultatConstruction = await avancerConstruction(
            this.config.pool,
            cfg.depots,
            cfg.construction,
            x,
            {
              organisationId: x.principal.organisationId,
              id: o.identifiant(id),
              ...(n.nomImage !== undefined ? { nomImage: n.nomImage } : {}),
              ...(n.modele !== undefined ? { modele: n.modele } : {}),
              ...(n.tentative !== undefined ? { tentative: n.tentative } : {}),
              maintenant: this.maintenant(),
              auteur: x.auteur,
            },
          );
          return { statut: 200, reponse: res };
        },
      );
      o.envoyer(rep, r);
      return r.reponse;
    }

    /**
     * Déploiement chaîné : l'image construite (par empreinte) devient la nouvelle version de l'application, avec sa migration
     * éventuelle (paire code + base : sauvegarde, migration, sonde, retour arrière du code ET de la base). Réponse 202 + tâche.
     */
    @Post('depots-sources/:depotId/actions/deployer')
    @HttpCode(202)
    @o.Exige('applications:ecrire')
    async deployer(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('depotId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('deployerDepotSources', corps) as {
        applicationId: string;
        migration?: { id: string; compatiblePrecedente: boolean };
        retourBase?: 'restauration';
        horsConnexion?: unknown;
      };
      if (this.config.moteur === undefined)
        throw new ErreurMetier('DEPLOYMENT_ENGINE_NOT_CONFIGURED', 503, 'moteur de déploiement non configuré');
      const m = this.config.moteur;
      const registre = this.cfg().construction?.registreInterne ?? m.registreInterne;
      const r = await o.idempotent(this.config, req, 'deployerDepotSources', { id, corps }, async (c, x) => {
        const org = x.principal.organisationId;
        const l = await lireLigneDepot(c, org, o.identifiant(id));
        if (l.nature !== 'code' || l.image_depot === null || l.image_empreinte === null)
          throw new ErreurMetier(
            'SOURCE_NOT_BUILT',
            409,
            'APP-06 : ce dépôt n’a pas d’image construite : construire d’abord',
          );
        const a = await c.query('SELECT 1 FROM applications WHERE id = $1 AND organisation_id = $2', [
          o.identifiant(n.applicationId, 'APPLICATION_NOT_FOUND'),
          org,
        ]);
        if (a.rowCount !== 1) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
        const d: DemandeMiseAJour = {
          source: { image: `${registre}/${l.image_depot}@${l.image_empreinte}` },
          ...(n.migration !== undefined ? { migration: n.migration } : {}),
          ...(n.retourBase !== undefined ? { retourBase: n.retourBase } : {}),
        };
        // Choix « hors connexion » explicite : fusionné dans le manifeste, il prime sur souverain.yaml.
        if (n.horsConnexion !== undefined)
          await appliquerChoixApplication(c, x, m, org, n.applicationId, n.horsConnexion);
        const { tacheId } = await demanderMiseAJour(c, x, m, n.applicationId, d);
        await c.query(
          "UPDATE depots_sources SET etat = 'LIE', application_id = $3, lie_le = coalesce(lie_le, now()) WHERE id = $1 AND organisation_id = $2",
          [l.id, org, n.applicationId],
        );
        return { statut: 202, reponse: { tacheId, etat: 'EN_FILE', ressourceId: n.applicationId } };
      });
      o.envoyer(rep, r, `/api/v1/jobs/${(r.reponse as { tacheId: string }).tacheId}`);
      return r.reponse;
    }

    /** Import d'une base seule, appliqué sous le code en service (jamais de base orpheline). */
    @Post('depots-sources/:depotId/actions/appliquer-base')
    @HttpCode(200)
    @o.Exige('applications:ecrire')
    async appliquerBase(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('depotId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('appliquerBaseDepotSources', corps) as { applicationId: string };
      const cfg = this.cfg();
      const r = await o.idempotent(this.config, req, 'appliquerBaseDepotSources', { id, corps }, async (_c, x) => ({
        statut: 200,
        reponse: await appliquerBase(this.config.pool, cfg.depots, cfg.importBase, x, {
          organisationId: x.principal.organisationId,
          id: o.identifiant(id),
          applicationId: o.identifiant(n.applicationId, 'APPLICATION_NOT_FOUND'),
          maintenant: this.maintenant(),
        }),
      }));
      o.envoyer(rep, r);
      return r.reponse;
    }

    @Get('applications/:applicationId/paire')
    @o.Exige('applications:lire')
    async paire(
      @Req() req: Requete,
      @Param('applicationId') id: string,
    ): Promise<{ active: Paire | null; precedente: Paire | null }> {
      const x = o.contexteDe(req);
      const a = await this.config.pool.query('SELECT 1 FROM applications WHERE id = $1 AND organisation_id = $2', [
        o.identifiant(id, 'APPLICATION_NOT_FOUND'),
        x.principal.organisationId,
      ]);
      if (a.rowCount !== 1) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
      const active = (await paireActive(this.config.pool, { applicationId: id })) ?? null;
      const precedente =
        (await pairesDe(this.config.pool, { applicationId: id })).find((p) => p.etat === 'REMPLACEE') ?? null;
      return { active, precedente };
    }
  }
  return ControleurDepotsSources;
}

type PaquetFormat = 'zip' | 'tar' | 'tar.gz' | 'sql' | 'sql.gz' | 'dump';
type Requete = Parameters<OutilsSites['contexteDe']>[0];
