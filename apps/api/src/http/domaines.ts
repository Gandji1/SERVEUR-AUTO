/**
 * Routes `/domains` (DNS-04, DNS-06, DNS-08, DNS-09 ; contrat `contracts/openapi.yaml`, étiquette « domaines »).
 *
 * Deux sortes d'appelants, comme les routes de sauvegarde : un jeton d'API de locataire (portées `domaines:lire` /
 * `domaines:ecrire`, limité aux domaines de SON organisation : celui d'une autre est introuvable, 404) ou un compte de
 * la plateforme (droits `domaine.lire` / `domaine.gerer` de contracts/droits.yaml, évalués sur ses rôles actuels).
 * `suspendre`, `reactiver` et `supprimer_pour_abus` exigent en plus le droit `domaine.suspendre` d'un compte de la
 * plateforme sans condition à instruire : un jeton de locataire n'y a jamais accès, une condition non gérée refuse.
 *
 * Les enregistrements alimentent la zone par le registre (reconciliation-dns.ts) : aucune écriture DNS ici.
 * Fabrique : les outils de serveur.ts lui sont remis, qui n'est touché que pour l'inscrire (pas d'import circulaire).
 */
import { Body, Controller, Get, Headers, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import { autoriser, type Condition } from '@souverainnet/contracts';
import type { FastifyReply } from 'fastify';
import {
  agirSurDomaine,
  creerEnregistrementDomaine,
  EVENEMENTS_GERER,
  EVENEMENTS_NON_LIVRES,
  EVENEMENTS_SUSPENDRE,
  lireDomaine,
  listerDomaines,
  listerEnregistrements,
  origineDuDomaine,
  reserverDomaine,
  verifierDisponibilite,
  type LigneDomaine,
  type LigneEnregistrement,
} from '../domaine/domaines.js';
import { ErreurMetier } from '../domaine/erreurs.js';
import type { Portee } from '../domaine/jetons-api.js';
import type { Contexte } from '../domaine/organisations.js';
import type { Client } from '../donnees/base.js';
import { construirePage, filtres, horodatage, lirePage } from './pagination.js';
import type { ConfigApi, PrincipalPlateforme, Requete } from './serveur.js';
import { validerCorps } from './validation.js';

/** Outils de serveur.ts dont les routes ont besoin (injectés par serveur.ts lui-même). */
export interface OutilsDomaines {
  readonly CONFIG: symbol;
  readonly Plateforme: (action: string, gerees?: readonly Condition[], propre?: boolean) => MethodDecorator;
  readonly Exige: (p: Portee) => MethodDecorator;
  readonly contexteDe: (r: Requete) => Contexte & { principal: { id: string; organisationId: string } };
  readonly identifiant: (id: string, code?: string) => string;
  readonly envoyer: (
    rep: FastifyReply,
    r: { statut: number; reponse: unknown; rejoue: boolean },
    location?: string,
  ) => unknown;
  readonly idempotent: <T>(
    config: ConfigApi,
    req: Requete,
    operation: string,
    corps: unknown,
    travail: (c: Client, x: Contexte) => Promise<{ statut: number; reponse: T }>,
  ) => Promise<{ statut: number; reponse: T; rejoue: boolean }>;
  readonly idempotentPlateforme: <T>(
    config: ConfigApi,
    req: Requete,
    operation: string,
    corps: unknown,
    travail: (c: Client, x: Contexte & { plateforme: PrincipalPlateforme }) => Promise<{ statut: number; reponse: T }>,
  ) => Promise<{ statut: number; reponse: T; rejoue: boolean }>;
}

/** Appelant d'une route : `organisationId` nul pour un compte de la plateforme (toutes les organisations). */
interface Appelant {
  readonly organisationId: string | null;
  readonly principal: string;
  readonly plateforme: PrincipalPlateforme | undefined;
}

const ETATS_NOM = [
  'DISPONIBLE',
  'RESERVE',
  'ACTIF',
  'EXPIRATION_PROCHE',
  'GRACE',
  'RETENTION',
  'QUARANTAINE',
  'SUSPENDU',
  'GRACE_SUSPENDUE',
  'TRANSFERT_EN_ATTENTE',
  'BLOQUE',
  'REVUE',
] as const;

export const enDomaine = (l: LigneDomaine): Record<string, unknown> => {
  const origine = origineDuDomaine(l);
  return {
    id: l.id,
    etiquette: l.etiquette,
    extension: l.extension,
    organisationId: l.organisation_id,
    etat: l.etat,
    generation: l.generation,
    ...(l.echeance !== null ? { echeance: horodatage(l.echeance) } : {}),
    ...(origine !== null ? { origineN0: origine } : {}),
    version: l.version,
  };
};

const enEnregistrement = (l: LigneEnregistrement): Record<string, unknown> => ({
  id: l.id,
  nom: l.sous_domaine === '' ? '@' : l.sous_domaine,
  type: l.type,
  valeur: l.valeur,
  ...(l.priorite !== null ? { priorite: l.priorite } : {}),
  ttl: l.ttl,
  // Un CNAME dont la cible a changé d'état ou de détenteur est retiré de la zone publiée (E-15, D36) : à montrer.
  ...(l.desactive_le !== null ? { desactiveLe: horodatage(l.desactive_le) } : {}),
});

export function creerControleurDomaines(o: OutilsDomaines): new (config: ConfigApi) => object {
  @Controller('api/v1')
  class ControleurDomaines {
    constructor(@Inject(o.CONFIG) readonly config: ConfigApi) {}

    private appelant(req: Requete): Appelant {
      const p = req.souverain?.plateforme;
      if (p !== undefined) return { organisationId: null, principal: `oidc:${p.sujet}`, plateforme: p };
      const x = o.contexteDe(req);
      return {
        organisationId: x.principal.organisationId,
        principal: `jeton:${x.principal.id}`,
        plateforme: undefined,
      };
    }

    /** Cloisonnement : l'organisation d'un autre locataire est introuvable, pas interdite (aucune fuite d'existence). */
    private organisationVisible(a: Appelant, organisationId: string): void {
      o.identifiant(organisationId, 'ORGANIZATION_NOT_FOUND');
      if (a.organisationId !== null && a.organisationId !== organisationId)
        throw new ErreurMetier('ORGANIZATION_NOT_FOUND', 404, 'organisation introuvable');
    }

    private ecrire<T>(
      req: Requete,
      operation: string,
      corps: unknown,
      travail: (c: Client, x: Contexte, a: Appelant) => Promise<{ statut: number; reponse: T }>,
    ): Promise<{ statut: number; reponse: T; rejoue: boolean }> {
      const a = this.appelant(req);
      return a.plateforme !== undefined
        ? o.idempotentPlateforme(this.config, req, operation, corps, (c, x) => travail(c, x, a))
        : o.idempotent(this.config, req, operation, corps, (c, x) => travail(c, x, a));
    }

    private alerter = (s: { type: string; nomId: string }): void => {
      this.config.journal?.('alerte', 'signalement de nom (DNS-18)', { type: s.type, nomId: s.nomId });
    };

    /** DNS-04, E-21 : disponibilité d'un nom, avec le motif normalisé du refus. */
    @Get('domains/check')
    @o.Exige('domaines:lire')
    @o.Plateforme('domaine.lire')
    async verifier(@Query() q: Record<string, unknown>): Promise<unknown> {
      for (const nom of Object.keys(q))
        if (nom !== 'etiquette' && nom !== 'extension')
          throw new ErreurMetier('FILTER_UNKNOWN', 400, `paramètre non pris en charge : ${nom.slice(0, 64)}`);
      const { etiquette, extension } = q;
      if (typeof etiquette !== 'string' || typeof extension !== 'string' || etiquette === '' || extension === '')
        throw new ErreurMetier('VALIDATION_FAILED', 400, 'etiquette et extension sont obligatoires');
      if (etiquette.length > 253 || extension.length > 63)
        throw new ErreurMetier('VALIDATION_FAILED', 400, 'paramètre trop long');
      return verifierDisponibilite(this.config.pool, etiquette, extension);
    }

    @Get('domains')
    @o.Exige('domaines:lire')
    @o.Plateforme('domaine.lire')
    async lister(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
      const a = this.appelant(req);
      const d = lirePage(
        q,
        { organisationId: filtres.uuid(), etat: filtres.parmi(...ETATS_NOM) },
        this.config.curseurs,
        a.principal,
        'listerDomaines:id',
      );
      const filtreOrg = d.filtre['organisationId'];
      if (filtreOrg !== undefined) this.organisationVisible(a, String(filtreOrg));
      const lignes = await listerDomaines(this.config.pool, {
        organisationId: a.organisationId ?? (filtreOrg !== undefined ? String(filtreOrg) : null),
        etat: d.filtre['etat'] !== undefined ? String(d.filtre['etat']) : null,
        apres: d.position?.[0] !== undefined ? String(d.position[0]) : null,
        limite: d.limite + 1,
      });
      return construirePage(
        lignes,
        d,
        this.config.curseurs,
        a.principal,
        'listerDomaines:id',
        (l) => [l.id],
        enDomaine,
      );
    }

    /** DNS-06 : réservation atomique pour une organisation ; un seul gagnant, 409 NAME_TAKEN pour les autres. */
    @Post('domains')
    @o.Exige('domaines:ecrire')
    @o.Plateforme('domaine.gerer')
    async reserver(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('reserverDomaine', corps) as {
        organisationId: string;
        etiquette: string;
        extension: string;
      };
      this.organisationVisible(this.appelant(req), n.organisationId);
      const r = await this.ecrire(req, 'reserverDomaine', corps, async (c, x) => ({
        statut: 201,
        reponse: enDomaine(
          await reserverDomaine(c, x, n.organisationId, n.etiquette, n.extension, { alerter: this.alerter }),
        ),
      }));
      return o.envoyer(rep, r, `/api/v1/domains/${(r.reponse as { id: string }).id}`);
    }

    @Get('domains/:domaineId')
    @o.Exige('domaines:lire')
    @o.Plateforme('domaine.lire')
    async lire(@Req() req: Requete, @Param('domaineId') id: string): Promise<unknown> {
      o.identifiant(id, 'DOMAIN_NOT_FOUND');
      return enDomaine(await lireDomaine(this.config.pool, id, this.appelant(req).organisationId));
    }

    /**
     * E-21, E-22 : événement de la machine « nom » permis à l'appelant. Le droit se juge ICI selon l'événement : `domaine.gerer`
     * (décorateur) pour attribuer, libérer, renouveler, supprimer ; `domaine.suspendre` de plus pour les actions de la
     * plateforme. Le transfert (4 événements) n'est pas servi : 501 ACTION_NOT_DELIVERED (le corps du contrat ne désigne
     * aucune partie).
     */
    @Post('domains/:domaineId/actions/:evenement')
    @o.Exige('domaines:ecrire')
    @o.Plateforme('domaine.gerer')
    async agir(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('domaineId') id: string,
      @Param('evenement') evenement: string,
      @Headers('if-match') siVersion: string | undefined,
      @Body() corps: unknown,
    ): Promise<unknown> {
      o.identifiant(id, 'DOMAIN_NOT_FOUND');
      const m = validerCorps('agirSurDomaine', corps) as { motif?: string };
      const a = this.appelant(req);
      if (EVENEMENTS_NON_LIVRES.has(evenement))
        throw new ErreurMetier('ACTION_NOT_DELIVERED', 501, `l'action « ${evenement} » n'est pas livrée`);
      if (!EVENEMENTS_GERER.has(evenement) && !EVENEMENTS_SUSPENDRE.has(evenement))
        throw new ErreurMetier('ACTION_UNKNOWN', 404, `action inconnue : ${evenement.slice(0, 40)}`);
      if (EVENEMENTS_SUSPENDRE.has(evenement)) {
        if (a.plateforme === undefined)
          throw new ErreurMetier('FORBIDDEN', 403, 'droit requis : domaine.suspendre (compte de la plateforme)');
        const d = autoriser(a.plateforme.attributions, 'domaine.suspendre', { organisationId: null });
        if (!d.permis) throw new ErreurMetier('FORBIDDEN', 403, 'droit requis : domaine.suspendre');
        if (d.conditions.length > 0)
          throw new ErreurMetier('APPROVAL_REQUIRED', 403, `condition requise : ${d.conditions.join(', ')}`);
      }
      const version = siVersion?.replace(/^"(.*)"$/, '$1');
      const r = await this.ecrire(req, 'agirSurDomaine', corps, async (c, x) => ({
        statut: 200,
        reponse: enDomaine(
          await agirSurDomaine(c, x, id, evenement, {
            organisationId: a.organisationId,
            ...(m.motif !== undefined ? { motif: m.motif } : {}),
            ...(version !== undefined ? { version } : {}),
          }),
        ),
      }));
      return o.envoyer(rep, r);
    }

    @Get('domains/:domaineId/records')
    @o.Exige('domaines:lire')
    @o.Plateforme('domaine.lire')
    async listerEnregistrements(
      @Req() req: Requete,
      @Param('domaineId') id: string,
      @Query() q: Record<string, unknown>,
    ): Promise<unknown> {
      o.identifiant(id, 'DOMAIN_NOT_FOUND');
      const a = this.appelant(req);
      const tri = `listerEnregistrements:${id}:id`;
      const d = lirePage(q, {}, this.config.curseurs, a.principal, tri);
      await lireDomaine(this.config.pool, id, a.organisationId);
      const lignes = await listerEnregistrements(
        this.config.pool,
        id,
        d.position?.[0] !== undefined ? String(d.position[0]) : null,
        d.limite + 1,
      );
      return construirePage(lignes, d, this.config.curseurs, a.principal, tri, (l) => [l.id], enEnregistrement);
    }

    /** DNS-08, DNS-09, E-14 : contrôles de type, d'adresse (plages du MOA seulement), CNAME, durée de vie. */
    @Post('domains/:domaineId/records')
    @o.Exige('domaines:ecrire')
    @o.Plateforme('domaine.gerer')
    async creerEnregistrement(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('domaineId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      o.identifiant(id, 'DOMAIN_NOT_FOUND');
      const n = validerCorps('creerEnregistrement', corps) as {
        nom: string;
        type: 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT';
        valeur: string;
        priorite?: number;
        ttl: number;
      };
      const a = this.appelant(req);
      const plages = {
        publiquesMoa: this.config.plagesPubliquesMoa ?? [],
        refus: this.config.crochets.politique,
      };
      const r = await this.ecrire(req, 'creerEnregistrement', corps, async (c, x) => {
        const domaine = await lireDomaine(c, id, a.organisationId, true);
        const e = await creerEnregistrementDomaine(c, x, domaine, n, plages, { alerter: this.alerter });
        return {
          statut: 201,
          reponse: enEnregistrement({ ...e, desactive_le: null }),
        };
      });
      return o.envoyer(rep, r, `/api/v1/domains/${id}/records`);
    }
  }
  return ControleurDomaines;
}
