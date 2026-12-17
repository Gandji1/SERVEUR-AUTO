import { Body, Controller, Get, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { MACHINES, type Condition } from '@souverainnet/contracts';
import {
  annulerChangement,
  approuverChangement,
  conclureChangement,
  declarerGel,
  declencherChangement,
  demanderChangement,
  echouerEssaiPreproduction,
  enregistrerPassagePreproduction,
  evaluerChangement,
  lireChangement,
  listerChangements,
  ouvrirEssaiPreproduction,
  refuserChangement,
  type DemandeChangement,
  type PassagePreproduction,
  type Risque,
  type VueChangement,
} from '../domaine/changements.js';
import { ErreurMetier } from '../domaine/erreurs.js';
import type { Contexte } from '../domaine/organisations.js';
import type { Client } from '../donnees/base.js';
import { construirePage, filtres, horodatage, lirePage } from './pagination.js';
import type { ConfigApi, PrincipalPlateforme, Requete } from './serveur.js';
import { validerCorps } from './validation.js';

/**
 * EXP-05, EXP-06 : routes des changements, de la pré-production, de l'approbation, du déclenchement et du gel.
 *
 * Règles :
 *  - le demandeur, l'approbateur, le déclencheur et le déclarant du gel sont le compte AUTHENTIFIÉ de la requête
 *    (`oidc:<sujet>`), jamais un champ du corps (les schémas du contrat refusent tout champ inconnu) ;
 *  - le rôle de l'approbateur n'est pas affirmé : la base le relit (migration 0046, appartenances actuelles) ;
 *  - seuls les comptes de la plateforme y accèdent (jeton d'API, agent ou système : 401) ; la session du compte de
 *    secours (SEC-07, sans second facteur OIDC) n'écrit pas ici (ENG-10) ;
 *  - ces routes ne modifient JAMAIS la production : elles portent la décision et sa preuve (ENG-10) ;
 *  - toute écriture exige Idempotency-Key (API-04), portée par (plateforme, compte, opération, clé).
 *
 * LIMITE (EXP-05, TST-39) : la preuve de pré-production (`preproduction-proof`) est SAISIE par l'appelant, sous
 * forme d'empreintes. La base refuse une preuve incohérente (retour arrière différent de l'état initial, versions
 * différentes, moins de trois machines prêtes, grappe qui n'est pas une pré-production, autre empreinte de
 * changement) mais ne peut pas la MESURER. La mesure réelle sur la mini-grappe est tests/grappe/preproduction.test.ts
 * (infra/preprod/preprod.sh) ; sans elle, une preuve saisie vaut déclaration, pas mesure.
 */

/** Ce que serveur.ts met à disposition des contrôleurs placés dans un fichier à part (évite l'import circulaire). */
export interface OutilsServeur {
  readonly CONFIG: symbol;
  readonly Plateforme: (action: string, gerees?: readonly Condition[]) => MethodDecorator;
  readonly contextePlateforme: (r: Requete) => Contexte & { plateforme: PrincipalPlateforme };
  readonly idempotentPlateforme: <T>(
    config: ConfigApi,
    req: Requete,
    operation: string,
    corps: unknown,
    travail: (c: Client, x: Contexte & { plateforme: PrincipalPlateforme }) => Promise<{ statut: number; reponse: T }>,
  ) => Promise<{ statut: number; reponse: T; rejoue: boolean }>;
  readonly envoyer: (
    rep: FastifyReply,
    r: { statut: number; reponse: unknown; rejoue: boolean },
    location?: string,
  ) => unknown;
  readonly identifiant: (id: string, code?: string) => string;
}

export type EvenementChangement =
  'ouvrir_essai' | 'echouer_essai' | 'approuver' | 'refuser' | 'declencher' | 'terminer' | 'revenir' | 'annuler';
/** Événements dont le motif est obligatoire (une décision négative ou un retour se justifient). */
export const MOTIF_REQUIS: readonly EvenementChangement[] = ['echouer_essai', 'refuser', 'revenir', 'annuler'];

const date = (brut: string): Date => {
  const d = new Date(brut);
  if (Number.isNaN(d.getTime())) throw new ErreurMetier('VALIDATION_FAILED', 400, 'horodatage invalide');
  return d;
};

export const vueChangement = (v: VueChangement): Record<string, unknown> => ({
  id: v.id,
  titre: v.titre,
  description: v.description,
  cible: v.cible,
  empreinte: v.empreinte,
  demandeur: v.demandeur,
  urgent: v.urgent,
  risque: v.risque,
  evaluation: v.evaluation,
  planRetourArriere: v.planRetourArriere,
  fenetre: v.fenetre === null ? null : { debut: horodatage(v.fenetre.debut), fin: horodatage(v.fenetre.fin) },
  etat: v.etat,
  declenchePar: v.declenchePar,
  creeLe: horodatage(v.creeLe),
  majLe: horodatage(v.majLe),
});

export function creerControleurChangements(o: OutilsServeur): new (config: ConfigApi) => object {
  const { Plateforme, contextePlateforme, idempotentPlateforme, envoyer, identifiant } = o;

  /** ENG-10 : la session du compte de secours (sujet « secours-… ») n'écrit pas ici. */
  const sansSecours = (x: { plateforme: PrincipalPlateforme }): void => {
    if (x.plateforme.sujet.startsWith('secours-'))
      throw new ErreurMetier(
        'CHANGE_BREAK_GLASS_REFUSED',
        403,
        'la session du compte de secours ne décide pas d’un changement (ENG-10)',
      );
  };

  @Controller('api/v1')
  class ControleurChangements {
    constructor(@Inject(o.CONFIG) private readonly config: ConfigApi) {}

    @Get('changes')
    @Plateforme('changement.lire')
    async lister(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
      const x = contextePlateforme(req);
      const principal = x.auteur;
      const d = lirePage(
        q,
        { etat: filtres.parmi(...Object.keys(MACHINES.changement.etats)) },
        this.config.curseurs,
        principal,
        'listerChangements:id',
      );
      const l = await listerChangements(this.config.pool, {
        apres: d.position?.[0] === undefined ? null : String(d.position[0]),
        etat: typeof d.filtre['etat'] === 'string' ? d.filtre['etat'] : null,
        limite: d.limite + 1,
      });
      return construirePage(
        l,
        d,
        this.config.curseurs,
        principal,
        'listerChangements:id',
        (v) => [v.id],
        vueChangement,
      );
    }

    @Get('changes/:changementId')
    @Plateforme('changement.lire')
    async lire(@Param('changementId') id: string): Promise<unknown> {
      const v = await lireChangement(this.config.pool, identifiant(id, 'CHANGE_NOT_FOUND'));
      if (v === undefined) throw new ErreurMetier('CHANGE_NOT_FOUND', 404, 'changement introuvable');
      return {
        ...vueChangement(v),
        approbations: v.approbations.map((a) => ({
          approuvePar: a.approuvePar,
          approuveeLe: horodatage(a.approuveeLe),
        })),
        preuves: v.preuves.map((p) => ({
          grappe: p.grappe,
          empreinteChangement: p.empreinteChangement,
          mesureeLe: horodatage(p.mesureeLe),
        })),
      };
    }

    @Post('changes')
    @Plateforme('changement.demander')
    async demander(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      sansSecours(contextePlateforme(req));
      const n = validerCorps('demanderChangement', corps) as DemandeChangement;
      const r = await idempotentPlateforme(this.config, req, 'demanderChangement', corps, async (c, x) => {
        const id = await demanderChangement(c, x, n);
        const v = await lireChangement(c, id);
        return { statut: 201, reponse: v === undefined ? { id } : vueChangement(v) };
      });
      return envoyer(rep, r, `/api/v1/changes/${(r.reponse as { id: string }).id}`);
    }

    @Post('changes/:changementId/evaluation')
    @Plateforme('changement.demander')
    async evaluer(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('changementId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      sansSecours(contextePlateforme(req));
      identifiant(id, 'CHANGE_NOT_FOUND');
      const n = validerCorps('evaluerChangement', corps) as {
        risque: Risque;
        evaluation: string;
        planRetourArriere: string;
        fenetre: { debut: string; fin: string };
      };
      const fenetre = { debut: date(n.fenetre.debut), fin: date(n.fenetre.fin) };
      const r = await idempotentPlateforme(this.config, req, 'evaluerChangement', corps, async (c, x) => {
        const etat = await evaluerChangement(c, x, id, {
          risque: n.risque,
          evaluation: n.evaluation,
          planRetourArriere: n.planRetourArriere,
          fenetre,
        });
        return { statut: 200, reponse: { etat } };
      });
      return envoyer(rep, r);
    }

    @Post('changes/:changementId/preproduction-proof')
    @Plateforme('changement.preproduction')
    async preuve(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('changementId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      sansSecours(contextePlateforme(req));
      identifiant(id, 'CHANGE_NOT_FOUND');
      const n = validerCorps('enregistrerPreuvePreproduction', corps) as PassagePreproduction;
      const r = await idempotentPlateforme(this.config, req, 'enregistrerPreuvePreproduction', corps, async (c, x) => ({
        statut: 201,
        reponse: await enregistrerPassagePreproduction(c, x, id, n),
      }));
      return envoyer(rep, r);
    }

    @Post('changes/:changementId/enhanced-approval')
    @Plateforme('changement.approuver_renforce', ['double_approbation'])
    approuverRenforce(
      @Req() q: Requete,
      @Res({ passthrough: true }) r: FastifyReply,
      @Param('changementId') id: string,
      @Body() b: unknown,
    ): Promise<unknown> {
      return this.agir(q, r, id, b, 'approuver', true);
    }

    @Post('changes/:changementId/actions/ouvrir_essai')
    @Plateforme('changement.preproduction')
    ouvrirEssai(
      @Req() q: Requete,
      @Res({ passthrough: true }) r: FastifyReply,
      @Param('changementId') id: string,
      @Body() b: unknown,
    ): Promise<unknown> {
      return this.agir(q, r, id, b, 'ouvrir_essai');
    }

    @Post('changes/:changementId/actions/echouer_essai')
    @Plateforme('changement.preproduction')
    echouerEssai(
      @Req() q: Requete,
      @Res({ passthrough: true }) r: FastifyReply,
      @Param('changementId') id: string,
      @Body() b: unknown,
    ): Promise<unknown> {
      return this.agir(q, r, id, b, 'echouer_essai');
    }

    @Post('changes/:changementId/actions/approuver')
    @Plateforme('changement.approuver', ['approbation_distincte'])
    approuver(
      @Req() q: Requete,
      @Res({ passthrough: true }) r: FastifyReply,
      @Param('changementId') id: string,
      @Body() b: unknown,
    ): Promise<unknown> {
      return this.agir(q, r, id, b, 'approuver');
    }

    @Post('changes/:changementId/actions/refuser')
    @Plateforme('changement.approuver', ['approbation_distincte'])
    refuser(
      @Req() q: Requete,
      @Res({ passthrough: true }) r: FastifyReply,
      @Param('changementId') id: string,
      @Body() b: unknown,
    ): Promise<unknown> {
      return this.agir(q, r, id, b, 'refuser');
    }

    @Post('changes/:changementId/actions/declencher')
    @Plateforme('changement.declencher')
    declencher(
      @Req() q: Requete,
      @Res({ passthrough: true }) r: FastifyReply,
      @Param('changementId') id: string,
      @Body() b: unknown,
    ): Promise<unknown> {
      return this.agir(q, r, id, b, 'declencher');
    }

    @Post('changes/:changementId/actions/terminer')
    @Plateforme('changement.declencher')
    terminer(
      @Req() q: Requete,
      @Res({ passthrough: true }) r: FastifyReply,
      @Param('changementId') id: string,
      @Body() b: unknown,
    ): Promise<unknown> {
      return this.agir(q, r, id, b, 'terminer');
    }

    @Post('changes/:changementId/actions/revenir')
    @Plateforme('changement.declencher')
    revenir(
      @Req() q: Requete,
      @Res({ passthrough: true }) r: FastifyReply,
      @Param('changementId') id: string,
      @Body() b: unknown,
    ): Promise<unknown> {
      return this.agir(q, r, id, b, 'revenir');
    }

    @Post('changes/:changementId/actions/annuler')
    @Plateforme('changement.demander')
    annuler(
      @Req() q: Requete,
      @Res({ passthrough: true }) r: FastifyReply,
      @Param('changementId') id: string,
      @Body() b: unknown,
    ): Promise<unknown> {
      return this.agir(q, r, id, b, 'annuler');
    }

    @Post('freezes')
    @Plateforme('gel.declarer')
    async gel(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      sansSecours(contextePlateforme(req));
      const n = validerCorps('declarerGel', corps) as { debut: string; fin: string; motif: string };
      const periode = { debut: date(n.debut), fin: date(n.fin) };
      const r = await idempotentPlateforme(this.config, req, 'declarerGel', corps, async (c, x) => ({
        statut: 201,
        reponse: { id: await declarerGel(c, x, periode, n.motif) },
      }));
      return envoyer(rep, r);
    }

    private async agir(
      req: Requete,
      rep: FastifyReply,
      id: string,
      corps: unknown,
      evenement: EvenementChangement,
      renforcee = false,
    ): Promise<unknown> {
      sansSecours(contextePlateforme(req));
      identifiant(id, 'CHANGE_NOT_FOUND');
      const p = validerCorps('agirSurChangement', corps) as { motif?: string };
      const motif = p.motif?.trim();
      if (MOTIF_REQUIS.includes(evenement) && (motif === undefined || motif.length < 3))
        throw new ErreurMetier('VALIDATION_FAILED', 422, `motif obligatoire pour ${evenement}`);
      const r = await idempotentPlateforme(
        this.config,
        req,
        `agirSurChangement:${evenement}${renforcee ? ':renforce' : ''}`,
        corps,
        async (c, x) => {
          const m = motif ?? '';
          switch (evenement) {
            case 'ouvrir_essai':
              return { statut: 200, reponse: { etat: await ouvrirEssaiPreproduction(c, x, id) } };
            case 'echouer_essai':
              return { statut: 200, reponse: { etat: await echouerEssaiPreproduction(c, x, id, m) } };
            case 'approuver':
              return {
                statut: 200,
                // Le compte qui approuve est celui du principal authentifié (jamais un champ du corps) ; son rôle
                // super_administrateur est relu par la base à l'insertion (migration 0046).
                reponse: await approuverChangement(c, x, id, { approbateurId: x.plateforme.utilisateurId, renforcee }),
              };
            case 'refuser':
              return { statut: 200, reponse: { etat: await refuserChangement(c, x, id, m) } };
            case 'declencher':
              return { statut: 200, reponse: { etat: await declencherChangement(c, x, id) } };
            case 'terminer':
              return { statut: 200, reponse: { etat: await conclureChangement(c, x, id, 'terminer', motif) } };
            case 'revenir':
              return { statut: 200, reponse: { etat: await conclureChangement(c, x, id, 'revenir', m) } };
            case 'annuler':
              return { statut: 200, reponse: { etat: await annulerChangement(c, x, id, m) } };
          }
        },
      );
      return envoyer(rep, r);
    }
  }
  return ControleurChangements;
}
