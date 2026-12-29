/**
 * D33, E-36 — routes du pont de courriel vers l'extérieur (plateforme seulement : comptes OIDC, droits relus à chaque
 * requête). Le pont est FERMÉ tant que la configuration du MOA est vide (voir domaine/pont-courriel.ts) : les routes de
 * dépôt répondent alors 409, jamais un succès simulé.
 *
 *   GET  /bridge                                              état : ouvert ou non, éléments manquants, arrêts, file (sortie.lire)
 *   GET  /bridge/aliases                                      alias externes (sortie.lire)
 *   POST /bridge/aliases                                      associe l'alias d'une boîte interne (region.gerer)
 *   GET  /bridge/journal                                      tout courrier qui franchit le pont, sans corps (sortie.lire)
 *   POST /bridge/sortants                                     dépose un courriel sortant dans la file persistante (region.gerer)
 *   POST /bridge/organisations/{organisationId}/actions/{a}   activer (avec quota quotidien), désactiver (region.gerer)
 *   POST /bridge/organisations/{organisationId}/abus          arrêt immédiat pour abus, file annulée (abus.traiter)
 *   POST /bridge/arret                                        arrêt immédiat de tout le pont de la région (abus.traiter)
 *   POST /bridge/reprise                                      lève un arrêt, global ou d'une organisation (region.gerer)
 *
 * Les enregistrements DNS (SPF, DKIM, DMARC) ne sont PAS servis ici : ils se déduisent de la clé DKIM, qui n'est lue que
 * par l'outil du pont (`outils/pont-courriel.ts dns`), jamais par l'API. Contrôleur fabriqué à partir du jeton de
 * configuration de serveur.ts, comme celui des services transverses.
 */
import { Body, Controller, Get, Headers, Inject, Param, Post, Query, Req, Res, SetMetadata } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ErreurMetier } from '../domaine/erreurs.js';
import type { Contexte } from '../domaine/organisations.js';
import type { MotifPont } from '../domaine/pont-courriel-message.js';
import {
  activerOrganisation,
  arreter,
  associerAlias,
  deposer,
  desactiverOrganisation,
  lever,
  lireEtat,
  listerAlias,
  listerJournalPont,
  type AliasPont,
  type ContextePont,
  type EntreeJournalPont,
} from '../domaine/pont-courriel.js';
import { pontDeLEnvironnement } from '../infra/pont-courriel-env.js';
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

/** Code, statut et message HTTP de chaque motif de refus du pont. */
const REFUS: Readonly<Record<MotifPont, readonly [string, number, string]>> = {
  CONFIG_ABSENTE: [
    'BRIDGE_MODALITIES_MISSING',
    409,
    'D33, E-36 : configuration du MOA incomplète ; le pont reste fermé',
  ],
  SERVICE_INACTIF: ['BRIDGE_LOCKED', 409, 'D33 : le service bridge n’est pas actif dans la région'],
  ARRET_URGENCE: ['BRIDGE_STOPPED', 409, 'arrêt immédiat en vigueur pour la région'],
  ARRET_ORGANISATION: ['BRIDGE_STOPPED', 409, 'arrêt immédiat en vigueur pour l’organisation'],
  ORGANISATION_INACTIVE: ['BRIDGE_ORG_DISABLED', 403, 'pont désactivé pour cette organisation'],
  QUOTA_JOUR: ['BRIDGE_QUOTA_EXCEEDED', 429, 'quota quotidien de l’organisation atteint'],
  ALIAS_INCONNU: ['BRIDGE_ALIAS_UNKNOWN', 404, 'aucun alias externe pour cette boîte'],
  DESTINATAIRE_INVALIDE: ['BRIDGE_RECIPIENT_INVALID', 422, 'destinataire invalide ou absent'],
  DESTINATAIRE_INTERNE: ['BRIDGE_RECIPIENT_INTERNAL', 422, 'le pont ne sert que les destinataires externes'],
  MESSAGE_INVALIDE: ['BRIDGE_MESSAGE_INVALID', 422, 'message mal formé'],
  TAILLE: ['BRIDGE_MESSAGE_TOO_LARGE', 413, 'message trop grand ou vide'],
  FUITE_ADRESSE_INTERNE: ['BRIDGE_HEADER_LEAK', 422, 'un en-tête porterait une adresse interne'],
  ABUS: ['BRIDGE_STOPPED', 409, 'abus constaté'],
  RELAIS_INDISPONIBLE: ['BRIDGE_RELAY_UNAVAILABLE', 503, 'relais indisponible'],
  RELAIS_REFUSE: ['BRIDGE_RELAY_REFUSED', 502, 'relais : refus'],
  CLE_DKIM_INVALIDE: ['BRIDGE_DKIM_KEY_INVALID', 409, 'clé DKIM absente ou invalide'],
  TENTATIVES_EPUISEES: ['BRIDGE_RETRIES_EXHAUSTED', 502, 'tentatives épuisées'],
};

const enAlias = (a: AliasPont): Record<string, unknown> => ({
  id: a.id,
  organisationId: a.organisationId,
  aliasLocal: a.aliasLocal,
  creeLe: horodatage(a.creeLe),
});

const enJournal = (e: EntreeJournalPont): Record<string, unknown> => ({
  id: e.id,
  instant: horodatage(e.instant),
  direction: e.direction,
  decision: e.decision,
  ...(e.motif !== null ? { motif: e.motif } : {}),
  ...(e.organisationId !== null ? { organisationId: e.organisationId } : {}),
  ...(e.aliasLocal !== null ? { aliasLocal: e.aliasLocal } : {}),
  ...(e.messageId !== null ? { messageId: e.messageId } : {}),
  domaines: e.domaines,
  nbDestinataires: e.nbDestinataires,
  octets: e.octets,
});

export interface OptionsPontCourriel {
  readonly CONFIG: symbol;
  /** Environnement lu à chaque requête (configuration du MOA) ; `process.env` par défaut. */
  readonly environnement?: () => Readonly<Record<string, string | undefined>>;
}

export function creerControleurPontCourriel(o: OptionsPontCourriel): new (config: ConfigApi) => object {
  @Controller('api/v1/bridge')
  class ControleurPontCourriel {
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

    private async contexte(): Promise<ContextePont> {
      const r = await this.config.pool.query<{ region: string }>('SELECT region_locale() AS region');
      return {
        region: r.rows[0]?.region ?? '',
        config: pontDeLEnvironnement((o.environnement ?? (() => process.env))()),
      };
    }

    @Get()
    @Plateforme('sortie.lire')
    async lireEtatPont(): Promise<unknown> {
      const e = await lireEtat(this.config.pool, await this.contexte());
      return {
        ouvert: e.ouvert,
        ...(e.motifFermeture !== null ? { motifFermeture: e.motifFermeture } : {}),
        configurationManquante: e.configurationManquante,
        arrets: e.arrets.map((a) => ({
          id: a.id,
          ...(a.organisationId !== null ? { organisationId: a.organisationId } : {}),
          motif: a.motif,
          decideLe: horodatage(a.decideLe),
        })),
        organisationsActives: e.organisationsActives,
        file: e.file,
      };
    }

    @Get('aliases')
    @Plateforme('sortie.lire')
    async listerAliasPont(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
      const x = this.plateforme(req);
      const tri = 'listerAliasPont:id';
      const d = lirePage(q, { organisationId: filtres.uuid() }, this.config.curseurs, x.auteur, tri);
      const l = await listerAlias(this.config.pool, {
        ...(d.filtre['organisationId'] !== undefined ? { organisationId: String(d.filtre['organisationId']) } : {}),
        ...(d.position?.[0] !== undefined ? { apres: String(d.position[0]) } : {}),
        limite: d.limite + 1,
      });
      return construirePage(l, d, this.config.curseurs, x.auteur, tri, (a) => [a.id], enAlias);
    }

    @Post('aliases')
    @Plateforme('region.gerer')
    async associerAliasPont(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('associerAliasPont', corps) as { organisationId: string; boiteInterne: string };
      identifiant(n.organisationId, 'ORGANISATION_NOT_FOUND');
      const r = await this.ecrire(req, 'associerAliasPont', corps, async (c, x) => {
        const a = await associerAlias(c, x, n);
        return { statut: a.cree ? 201 : 200, reponse: enAlias(a.alias) };
      });
      return this.envoyer(rep, r);
    }

    @Get('journal')
    @Plateforme('sortie.lire')
    async listerJournalPontCourriel(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
      const x = this.plateforme(req);
      const tri = 'listerJournalPont:id';
      const d = lirePage(
        q,
        {
          organisationId: filtres.uuid(),
          decision: filtres.parmi('ACCEPTE', 'REFUSE', 'REJEU', 'ENVOYE', 'REPORTE', 'ECHEC', 'ANNULE', 'LIVRE'),
        },
        this.config.curseurs,
        x.auteur,
        tri,
      );
      const l = await listerJournalPont(this.config.pool, {
        ...(d.filtre['organisationId'] !== undefined ? { organisationId: String(d.filtre['organisationId']) } : {}),
        ...(d.filtre['decision'] !== undefined ? { decision: String(d.filtre['decision']) } : {}),
        ...(d.position?.[0] !== undefined ? { avant: String(d.position[0]) } : {}),
        limite: d.limite + 1,
      });
      return construirePage(l, d, this.config.curseurs, x.auteur, tri, (e) => [e.id], enJournal);
    }

    /**
     * Dépôt dans la file persistante. L'`Idempotency-Key` est la clé d'idempotence du message : un rejeu rend le même
     * message (202, `Idempotent-Replayed`) sans second envoi. Le refus est journalisé PUIS répondu (transaction validée).
     */
    @Post('sortants')
    @Plateforme('region.gerer')
    async deposerCourrielSortant(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Headers('idempotency-key') cle: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      this.plateforme(req);
      const n = validerCorps('deposerCourrielSortant', corps) as {
        organisationId: string;
        boiteInterne: string;
        destinataires: string[];
        message: string;
      };
      identifiant(n.organisationId, 'ORGANISATION_NOT_FOUND');
      const r = await deposer(this.config.pool, await this.contexte(), {
        organisationId: n.organisationId,
        boiteInterne: n.boiteInterne,
        destinataires: n.destinataires,
        message: Buffer.from(n.message, 'base64'),
        cleIdempotence: cle,
      });
      if (r.issue === 'REFUSE') {
        const [code, statut, message] = REFUS[r.motif];
        throw new ErreurMetier(code, statut, message);
      }
      void rep.code(202);
      if (r.issue === 'REJEU') void rep.header('idempotent-replayed', 'true');
      return {
        id: r.sortant.id,
        messageId: r.sortant.messageId,
        etat: r.sortant.etat,
        nbDestinataires: r.sortant.nbDestinataires,
        octets: r.sortant.octets,
      };
    }

    @Post('organisations/:organisationId/actions/:action')
    @Plateforme('region.gerer')
    async agirSurOrganisationPont(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('organisationId') id: string,
      @Param('action') action: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      identifiant(id, 'ORGANISATION_NOT_FOUND');
      if (action !== 'activer' && action !== 'desactiver')
        throw new ErreurMetier('ACTION_UNKNOWN', 404, `action inconnue : ${action.slice(0, 40)}`);
      const n = validerCorps('agirSurOrganisationPont', corps ?? {}) as { quotaJour?: number; motif?: string };
      if (action === 'activer' && n.quotaJour === undefined)
        throw new ErreurMetier('VALIDATION_FAILED', 400, 'quotaJour exigé : aucune valeur par défaut');
      const r = await this.ecrire(req, 'agirSurOrganisationPont', corps ?? {}, async (c, x) => ({
        statut: 200,
        reponse:
          action === 'activer'
            ? await activerOrganisation(c, x, {
                organisationId: id,
                quotaJour: n.quotaJour as number,
                ...(n.motif !== undefined ? { motif: n.motif } : {}),
              })
            : await desactiverOrganisation(c, x, {
                organisationId: id,
                ...(n.motif !== undefined ? { motif: n.motif } : {}),
              }),
      }));
      return this.envoyer(rep, r);
    }

    @Post('organisations/:organisationId/abus')
    @Plateforme('abus.traiter')
    async signalerAbusPont(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('organisationId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      identifiant(id, 'ORGANISATION_NOT_FOUND');
      const n = validerCorps('signalerAbusPont', corps) as { motif: string };
      const ctx = await this.contexte();
      const r = await this.ecrire(req, 'signalerAbusPont', corps, async (c, x) => {
        const a = await arreter(c, x, ctx, { organisationId: id, motif: n.motif });
        return { statut: 200, reponse: { arretId: a.arret.id, organisationId: id, messagesAnnules: a.annules } };
      });
      return this.envoyer(rep, r);
    }

    @Post('arret')
    @Plateforme('abus.traiter')
    async arreterPont(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('arreterPont', corps) as { motif: string };
      const ctx = await this.contexte();
      const r = await this.ecrire(req, 'arreterPont', corps, async (c, x) => {
        const a = await arreter(c, x, ctx, { motif: n.motif });
        return { statut: 200, reponse: { arretId: a.arret.id, motif: a.arret.motif } };
      });
      return this.envoyer(rep, r);
    }

    @Post('reprise')
    @Plateforme('region.gerer')
    async reprendrePont(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('reprendrePont', corps ?? {}) as { organisationId?: string };
      if (n.organisationId !== undefined) identifiant(n.organisationId, 'ORGANISATION_NOT_FOUND');
      const ctx = await this.contexte();
      const r = await this.ecrire(req, 'reprendrePont', corps ?? {}, async (c, x) => ({
        statut: 200,
        reponse: await lever(c, x, ctx, n.organisationId !== undefined ? { organisationId: n.organisationId } : {}),
      }));
      return this.envoyer(rep, r);
    }
  }
  return ControleurPontCourriel;
}
