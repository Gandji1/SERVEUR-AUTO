/**
 * Routes de la facturation et du modèle de coûts (T5-06 FIN-01 à FIN-04, FIN-06 ; T5-07 FIN-05), sous `/api/v1/billing`.
 *
 * Deux sortes d'appelants :
 *  - lecture (factures, plans, relances) : un jeton d'API de locataire (portée `consommation:lire`, droit
 *    `facturation.lire`) ne voit QUE les documents de son organisation (ceux d'une autre sont introuvables, 404) ; un
 *    compte de la plateforme (droit `facturation.lire`, super-administrateur et auditeur) voit tout ;
 *  - tout le reste est réservé à un compte de la plateforme : `facturation.gerer` (super-administrateur) pour publier,
 *    émettre, créditer, encaisser, relancer ; `facturation.lire` pour les exports et le rapport de rentabilité.
 * Toute écriture porte une Idempotency-Key (garde). Plans, paramètres, avoirs, paiements, séries, modèles et coûts passent
 * par l'idempotence du plan de contrôle (E-22). L'ÉMISSION, elle, est idempotente par construction : un locataire, un
 * mois, une facture (UNIQUE) ; elle n'emprunte pas la transaction sérialisable de l'idempotence, car le numéro sans trou
 * s'attribue sous verrou de ligne en lecture validée (migration 0096). Chaque écriture est auditée (ADM-06).
 *
 * Fabrique : les outils de serveur.ts lui sont remis ; serveur.ts n'est touché que pour l'inscrire.
 */
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ErreurMetier } from '../domaine/erreurs.js';
import {
  CATEGORIES,
  listerModeles,
  publierModele,
  rapportEnCsv,
  rapportRentabilite,
  saisirCoutReel,
  validerCoutReel,
  validerModele,
} from '../domaine/couts.js';
import {
  emettreAvoir,
  emettreFacture,
  emettreFacturesDuMois,
  listerFactures,
  lireFacture,
  validerAvoir,
  type VueAvoir,
  type VueFacture,
} from '../domaine/facturation.js';
import { exportComptableCsv } from '../domaine/facturation-export.js';
import {
  annulerPaiement,
  enregistrerPaiement,
  executerRelances,
  listerRelances,
  validerPaiement,
} from '../domaine/facturation-paiements.js';
import {
  creerSerie,
  listerParametres,
  listerPlans,
  listerSeries,
  publierParametres,
  publierPlan,
  validerParametres,
  validerPlan,
  validerSerie,
  verifierSerie,
  CLASSES,
  type Classe,
} from '../domaine/facturation-tarifs.js';
import type { Portee } from '../domaine/jetons-api.js';
import type { Contexte } from '../domaine/organisations.js';
import type { Client } from '../donnees/base.js';
import { construirePage, filtres, horodatage, lirePage } from './pagination.js';
import type { ConfigApi, PrincipalPlateforme, Requete } from './serveur.js';

/** Outils de serveur.ts dont les routes ont besoin (injectés par serveur.ts lui-même). */
export interface OutilsFacturation {
  readonly CONFIG: symbol;
  readonly Plateforme: (action: string) => MethodDecorator;
  readonly Exige: (p: Portee) => MethodDecorator;
  readonly contexteDe: (r: Requete) => Contexte & { principal: { id: string; organisationId: string } };
  readonly contextePlateforme: (r: Requete) => Contexte & { plateforme: PrincipalPlateforme };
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

interface Appelant {
  /** Nul pour un compte de la plateforme (toutes les organisations). */
  readonly organisationId: string | null;
  readonly principal: string;
  readonly plateforme: boolean;
}

const iso = (d: Date): string => horodatage(d);

export function vueFacture(f: VueFacture, plateforme: boolean): Record<string, unknown> {
  return {
    id: f.id,
    organisationId: f.organisationId,
    numero: f.numero,
    periode: { debut: iso(f.periodeDebut), fin: iso(f.periodeFin) },
    devise: f.devise,
    decimales: f.decimales,
    taxes: f.taxes,
    mentions: f.mentions,
    totalHt: f.totalHt,
    totalTaxes: f.totalTaxes,
    totalTtc: f.totalTtc,
    echeanceLe: iso(f.echeanceLe),
    emiseLe: iso(f.emiseLe),
    ...(plateforme ? { emisePar: f.emisePar, parametresVersion: f.parametresVersion } : {}),
    lignes: f.lignes,
    avoirs: f.avoirs.map(vueAvoir),
    paiements: f.paiements.map((p) => ({
      id: p.id,
      montant: p.montant,
      mode: p.mode,
      reference: p.reference,
      recuLe: p.recuLe,
      ...(plateforme ? { enregistrePar: p.enregistrePar } : {}),
      ...(p.annulation !== null ? { annulee: { motif: p.annulation.motif, le: iso(p.annulation.le) } } : {}),
    })),
    credite: f.credite,
    paye: f.paye,
    solde: f.solde,
    statut: f.statut,
  };
}
const vueAvoir = (a: VueAvoir): Record<string, unknown> => ({
  id: a.id,
  numero: a.numero,
  motif: a.motif,
  emisLe: iso(a.emisLe),
  totalHt: a.totalHt,
  totalTaxes: a.totalTaxes,
  totalTtc: a.totalTtc,
  taxes: a.taxes,
  lignes: a.lignes,
});

const MOIS = /^\d{4}-(0[1-9]|1[0-2])$/;
const refuser = (chemin: string, message: string): ErreurMetier =>
  new ErreurMetier('VALIDATION_FAILED', 400, 'corps de requête invalide', [{ chemin, code: 'INVALID_VALUE', message }]);

function corpsAvecMois(corps: unknown, avecOrganisation: boolean): { mois: string; organisationId?: string } {
  if (typeof corps !== 'object' || corps === null) throw refuser('/', 'objet attendu');
  const o = corps as Record<string, unknown>;
  for (const k of Object.keys(o))
    if (k !== 'mois' && !(avecOrganisation && k === 'organisationId')) throw refuser(`/${k}`, 'champ inconnu');
  if (typeof o['mois'] !== 'string' || !MOIS.test(o['mois'])) throw refuser('/mois', 'AAAA-MM');
  if (!avecOrganisation) return { mois: o['mois'] };
  if (typeof o['organisationId'] !== 'string') throw refuser('/organisationId', 'identifiant attendu');
  return { mois: o['mois'], organisationId: o['organisationId'] };
}

function dateIso(q: Record<string, unknown>, nom: string): Date {
  const v = q[nom];
  const d = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/.test(v) ? new Date(v) : null;
  if (d === null || Number.isNaN(d.getTime())) throw refuser(`/${nom}`, 'date ou horodatage ISO 8601');
  return d;
}
function seulement(q: Record<string, unknown>, permis: readonly string[]): void {
  for (const nom of Object.keys(q))
    if (!permis.includes(nom))
      throw new ErreurMetier('FILTER_UNKNOWN', 400, `paramètre non pris en charge : ${nom.slice(0, 64)}`);
}

export function creerControleurFacturation(o: OutilsFacturation): new (config: ConfigApi) => object {
  @Controller('api/v1')
  class ControleurFacturation {
    constructor(@Inject(o.CONFIG) private readonly config: ConfigApi) {}

    private appelant(req: Requete): Appelant {
      const p = req.souverain?.plateforme;
      if (p !== undefined) return { organisationId: null, principal: `oidc:${p.sujet}`, plateforme: true };
      const x = o.contexteDe(req);
      return { organisationId: x.principal.organisationId, principal: `jeton:${x.principal.id}`, plateforme: false };
    }
    private maintenant = (): Date => (this.config.horloge ?? (() => new Date()))();

    /* ── Lecture : locataire (son organisation) ou plateforme ── */

    @Get('billing/invoices')
    @o.Exige('consommation:lire')
    @o.Plateforme('facturation.lire')
    async lister(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
      const a = this.appelant(req);
      const d = lirePage(
        q,
        { organisationId: filtres.uuid(), impayees: filtres.parmi('true') },
        this.config.curseurs,
        a.principal,
        'listerFactures:id',
      );
      const filtreOrg = d.filtre['organisationId'];
      if (filtreOrg !== undefined && a.organisationId !== null && a.organisationId !== filtreOrg)
        throw new ErreurMetier('ORGANIZATION_NOT_FOUND', 404, 'organisation introuvable');
      const lignes = await listerFactures(this.config.pool, {
        organisationId: a.organisationId ?? (filtreOrg !== undefined ? String(filtreOrg) : null),
        apres: d.position?.[0] !== undefined ? String(d.position[0]) : null,
        limite: d.limite + 1,
        impayeesSeulement: d.filtre['impayees'] === 'true',
      });
      return construirePage(
        lignes,
        d,
        this.config.curseurs,
        a.principal,
        'listerFactures:id',
        (l) => [l.id],
        (l) => ({
          id: l.id,
          organisationId: l.organisationId,
          numero: l.numero,
          periode: { debut: iso(l.periodeDebut), fin: iso(l.periodeFin) },
          devise: l.devise,
          totalTtc: l.totalTtc,
          solde: l.solde,
          echeanceLe: iso(l.echeanceLe),
          emiseLe: iso(l.emiseLe),
        }),
      );
    }

    @Get('billing/invoices/:factureId')
    @o.Exige('consommation:lire')
    @o.Plateforme('facturation.lire')
    async lire(@Req() req: Requete, @Param('factureId') id: string): Promise<unknown> {
      o.identifiant(id, 'INVOICE_NOT_FOUND');
      const a = this.appelant(req);
      const f = await lireFacture(this.config.pool, id, a.organisationId ?? undefined);
      if (f === null) throw new ErreurMetier('INVOICE_NOT_FOUND', 404, 'facture introuvable');
      return vueFacture(f, a.plateforme);
    }

    @Get('billing/plans')
    @o.Exige('consommation:lire')
    @o.Plateforme('facturation.lire')
    async plans(@Query() q: Record<string, unknown>): Promise<unknown> {
      seulement(q, ['classe']);
      const c = q['classe'];
      if (c !== undefined && !(typeof c === 'string' && (CLASSES as readonly string[]).includes(c)))
        throw refuser('/classe', CLASSES.join(', '));
      const p = await listerPlans(this.config.pool, c as Classe | undefined);
      return { elements: p.map((x) => ({ ...x, effetLe: iso(x.effetLe) })) };
    }

    @Get('billing/reminders')
    @o.Exige('consommation:lire')
    @o.Plateforme('facturation.lire')
    async relances(@Req() req: Requete, @Query() q: Record<string, unknown>): Promise<unknown> {
      seulement(q, []);
      const a = this.appelant(req);
      const r = await listerRelances(this.config.pool, { organisationId: a.organisationId, limite: 200 });
      return {
        elements: r.map((x) => ({
          id: x.id,
          factureId: x.factureId,
          organisationId: x.organisationId,
          etape: x.etape,
          dueLe: iso(x.dueLe),
          effet: x.effet,
          evalueLe: iso(x.evalueLe),
        })),
      };
    }

    /* ── Plateforme : paramètres, plans, séries ── */

    @Get('billing/settings')
    @o.Plateforme('facturation.lire')
    async parametres(): Promise<unknown> {
      const p = await listerParametres(this.config.pool);
      return { elements: p.map((x) => ({ ...x, effetLe: iso(x.effetLe) })) };
    }

    @Post('billing/settings')
    @o.Plateforme('facturation.gerer')
    async publierParametres(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const p = validerParametres(corps);
      const r = await o.idempotentPlateforme(this.config, req, 'publierParametresFacturation', corps, async (c, x) => {
        const v = await publierParametres(c, x, p, this.maintenant());
        return { statut: 201, reponse: { ...v, effetLe: iso(v.effetLe) } };
      });
      return o.envoyer(rep, r);
    }

    @Post('billing/plans')
    @o.Plateforme('facturation.gerer')
    async publierPlan(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const p = validerPlan(corps);
      const r = await o.idempotentPlateforme(this.config, req, 'publierPlanTarifaire', corps, async (c, x) => {
        const v = await publierPlan(c, x, p, this.maintenant());
        return { statut: 201, reponse: { ...v, effetLe: iso(v.effetLe) } };
      });
      return o.envoyer(rep, r);
    }

    @Get('billing/series')
    @o.Plateforme('facturation.lire')
    async series(): Promise<unknown> {
      return { elements: await listerSeries(this.config.pool) };
    }

    @Post('billing/series')
    @o.Plateforme('facturation.gerer')
    async creerSerie(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const s = validerSerie(corps);
      const r = await o.idempotentPlateforme(this.config, req, 'creerSerieNumerotation', corps, async (c, x) => ({
        statut: 201,
        reponse: await creerSerie(c, x, s),
      }));
      return o.envoyer(rep, r);
    }

    /** Preuve de continuité : les numéros émis sont exactement 1..dernier, sans doublon ni trou. */
    @Get('billing/series/:code/verification')
    @o.Plateforme('facturation.lire')
    async verifierSerie(@Param('code') code: string): Promise<unknown> {
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(code))
        throw new ErreurMetier('BILLING_SERIES_NOT_FOUND', 404, 'série introuvable');
      return verifierSerie(this.config.pool, code);
    }

    /* ── Plateforme : émission, avoirs, paiements, relances ── */

    /** Émission d'une facture pour un locataire et un mois clos ; 201 si créée, 200 si elle existait déjà (rejeu). */
    @Post('billing/invoices')
    @o.Plateforme('facturation.gerer')
    async emettre(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const { mois, organisationId } = corpsAvecMois(corps, true);
      const x = o.contextePlateforme(req);
      const r = await emettreFacture(
        this.config.pool,
        x,
        o.identifiant(organisationId as string, 'ORGANIZATION_NOT_FOUND'),
        mois,
        {
          maintenant: this.maintenant(),
        },
      );
      void rep.code(r.creee ? 201 : 200);
      if (!r.creee) void rep.header('idempotent-replayed', 'true');
      void rep.header('location', `/api/v1/billing/invoices/${r.facture.id}`);
      return vueFacture(r.facture, true);
    }

    /** Émission de fin de mois pour tous les locataires mesurés (appelée par une tâche planifiée). */
    @Post('billing/invoices/actions/emit-month')
    @HttpCode(200)
    @o.Plateforme('facturation.gerer')
    async emettreMois(@Req() req: Requete, @Body() corps: unknown): Promise<unknown> {
      const { mois } = corpsAvecMois(corps, false);
      return emettreFacturesDuMois(this.config.pool, o.contextePlateforme(req), mois, {
        maintenant: this.maintenant(),
      });
    }

    @Post('billing/invoices/:factureId/credit-notes')
    @o.Plateforme('facturation.gerer')
    async avoir(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('factureId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      o.identifiant(id, 'INVOICE_NOT_FOUND');
      const d = validerAvoir(corps);
      const r = await o.idempotentPlateforme(this.config, req, 'emettreAvoir', corps, async (c, x) => {
        const a = await emettreAvoir(c, x, id, d);
        return { statut: 201, reponse: vueAvoir(a) };
      });
      return o.envoyer(rep, r);
    }

    @Post('billing/invoices/:factureId/payments')
    @o.Plateforme('facturation.gerer')
    async paiement(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('factureId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      o.identifiant(id, 'INVOICE_NOT_FOUND');
      const p = validerPaiement(corps);
      const r = await o.idempotentPlateforme(this.config, req, 'enregistrerPaiement', corps, async (c, x) => ({
        statut: 201,
        reponse: await enregistrerPaiement(c, x, id, p),
      }));
      return o.envoyer(rep, r);
    }

    @Post('billing/payments/:paiementId/actions/cancel')
    @HttpCode(200)
    @o.Plateforme('facturation.gerer')
    async annuler(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('paiementId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      o.identifiant(id, 'PAYMENT_NOT_FOUND');
      const m = (typeof corps === 'object' && corps !== null ? (corps as Record<string, unknown>) : {})['motif'];
      if (typeof m !== 'string') throw refuser('/motif', 'texte de 1 à 500');
      const r = await o.idempotentPlateforme(this.config, req, 'annulerPaiement', corps, async (c, x) => ({
        statut: 200,
        reponse: await annulerPaiement(c, x, id, m),
      }));
      return o.envoyer(rep, r);
    }

    /** Évalue les impayés et enregistre les étapes dues (FIN-03) ; appelée par une tâche planifiée. */
    @Post('billing/reminders/actions/run')
    @HttpCode(200)
    @o.Plateforme('facturation.gerer')
    async lancerRelances(@Req() req: Requete): Promise<unknown> {
      const r = await executerRelances(this.config.pool, o.contextePlateforme(req), this.maintenant());
      return {
        enregistrees: r.enregistrees.map((x) => ({
          id: x.id,
          factureId: x.factureId,
          organisationId: x.organisationId,
          etape: x.etape,
          effet: x.effet,
        })),
      };
    }

    /* ── Plateforme : export comptable, rentabilité, modèle de coûts ── */

    @Get('billing/exports/accounting')
    @o.Plateforme('facturation.lire')
    async exportComptable(
      @Res({ passthrough: true }) rep: FastifyReply,
      @Query() q: Record<string, unknown>,
    ): Promise<unknown> {
      seulement(q, ['du', 'au', 'organisationId']);
      const du = dateIso(q, 'du');
      const au = dateIso(q, 'au');
      if (au.getTime() - du.getTime() > 366 * 86_400_000) throw refuser('/au', 'période de 366 jours au plus');
      const org = q['organisationId'];
      if (org !== undefined && typeof org !== 'string') throw refuser('/organisationId', 'identifiant attendu');
      const csv = await exportComptableCsv(
        this.config.pool,
        du,
        au,
        org === undefined ? null : o.identifiant(org, 'ORGANIZATION_NOT_FOUND'),
      );
      void rep.header('content-type', 'text/csv; charset=utf-8');
      void rep.header('content-disposition', 'attachment; filename="export-comptable.csv"');
      return csv;
    }

    @Get('billing/reports/profitability')
    @o.Plateforme('facturation.lire')
    async rentabilite(
      @Res({ passthrough: true }) rep: FastifyReply,
      @Query() q: Record<string, unknown>,
    ): Promise<unknown> {
      seulement(q, ['mois', 'format']);
      const mois = q['mois'];
      if (typeof mois !== 'string' || !MOIS.test(mois)) throw refuser('/mois', 'AAAA-MM');
      const format = q['format'] ?? 'json';
      if (format !== 'json' && format !== 'csv') throw refuser('/format', 'json ou csv');
      const r = await rapportRentabilite(this.config.pool, mois);
      if (format === 'csv') {
        void rep.header('content-type', 'text/csv; charset=utf-8');
        void rep.header('content-disposition', `attachment; filename="rentabilite-${mois}.csv"`);
        return rapportEnCsv(r);
      }
      return r;
    }

    @Get('billing/cost-models')
    @o.Plateforme('facturation.lire')
    async modeles(): Promise<unknown> {
      return { elements: await listerModeles(this.config.pool), categories: CATEGORIES };
    }

    @Post('billing/cost-models')
    @o.Plateforme('facturation.gerer')
    async publierModele(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const m = validerModele(corps);
      const r = await o.idempotentPlateforme(this.config, req, 'publierModeleCouts', corps, async (c, x) => ({
        statut: 201,
        reponse: await publierModele(c, x, m, this.maintenant()),
      }));
      return o.envoyer(rep, r);
    }

    @Post('billing/actual-costs')
    @o.Plateforme('facturation.gerer')
    async coutReel(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const k = validerCoutReel(corps);
      const r = await o.idempotentPlateforme(this.config, req, 'saisirCoutReel', corps, async (c, x) => ({
        statut: 201,
        reponse: await saisirCoutReel(c, x, k),
      }));
      return o.envoyer(rep, r);
    }
  }
  return ControleurFacturation;
}
