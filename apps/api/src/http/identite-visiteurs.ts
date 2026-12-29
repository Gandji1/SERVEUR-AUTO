/**
 * T5-02 — routes de l'annuaire (SVC-01) et de l'identité des visiteurs (SVC-02, SVC-03, JUR-07).
 *
 * Routes du LOCATAIRE (jeton d'organisation, cloisonnées ; Idempotency-Key ; auditées ; dans contracts/openapi.yaml) :
 *   GET  /applications/{applicationId}/annuaire             déclaration et consentement à l'indexation
 *   POST /applications/{applicationId}/annuaire             consentir (titre, catégorie, mots-clés) ou se retirer
 *   GET  /applications/{applicationId}/identite-visiteurs   adoption du compte souverain et client Keycloak généré
 *   POST /applications/{applicationId}/identite-visiteurs   adopter (adresses de retour) ou retirer
 *
 * Routes PUBLIQUES (visiteurs ; comme l'accès sans installation, hors du contrat des routes authentifiées) :
 *   GET  /annuaire/recherche?q&categorie&limite&curseur     recherche interne des sites actifs consentants
 *   GET  /compte-souverain/connexion                        début du flux code + PKCE (302 vers Keycloak)
 *   GET  /compte-souverain/retour                           retour de Keycloak (302 vers la console)
 *   GET  /compte-souverain/moi                              compte courant (témoin de session)
 *   GET  /compte-souverain/export                           export JUR-07 (fichier JSON et empreinte)
 *   POST /compte-souverain/actions/supprimer                suppression (authentification récente, origine contrôlée)
 *   POST /compte-souverain/deconnexion                      fin de session
 * Les routes publiques ne répondent que si le service (annuaire, identite) est ACTIF dans la région (SVC-13) : un
 * service arrêté ou en panne laisse les sites et l'administration intacts (503 SERVICE_INACTIVE).
 *
 * Contrôleur fabriqué à partir des outils de serveur.ts (qui n'est touché que pour l'inscrire).
 */
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req, Res, SetMetadata } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  consentirAnnuaire,
  lireDeclaration,
  rechercherAnnuaire,
  retirerAnnuaire,
  serviceActif,
} from '../domaine/annuaire.js';
import { ErreurMetier } from '../domaine/erreurs.js';
import {
  adopterIdentite,
  exporterCompte,
  lireAdoption,
  representationClient,
  retirerAdoption,
  supprimerCompte,
  type Adoption,
} from '../domaine/identite-visiteurs.js';
import {
  ClesEmetteur,
  debuterConnexionVisiteur,
  effacerTemoinVisiteur,
  exigerAuthentificationRecente,
  lireTemoinVisiteur,
  ouvrirSessionVisiteur,
  revoquerSessionVisiteur,
  temoinConnexionVisiteur,
  temoinVisiteur,
  TEMOIN_CONNEXION_VISITEUR,
  TEMOIN_VISITEUR,
  terminerConnexionVisiteur,
  validerSessionVisiteur,
  ErreurConnexionVisiteur,
  DUREE_MAX_DEFAUT_S,
  type ConfigVisiteurs,
  type SessionVisiteur,
} from '../domaine/oidc-visiteurs.js';
import type { Portee, PrincipalJeton } from '../domaine/jetons-api.js';
import type { Contexte } from '../domaine/organisations.js';
import type { Client } from '../donnees/base.js';
import type { Politique } from './debit.js';
import { construirePage, filtres, horodatage, lirePage } from './pagination.js';
import type { ConfigApi, Requete } from './serveur.js';
import { validerCorps } from './validation.js';

declare module './serveur.js' {
  interface ConfigApi {
    /** T5-02 : identité des visiteurs (console « mon compte souverain ») ; absente : routes /compte-souverain en 404. */
    readonly visiteurs?: ConfigVisiteurs;
  }
}

/** Mêmes clés de métadonnées que la garde de serveur.ts (un test éprouve l'inventaire des routes publiques). */
const PUBLIQUE = 'souverain:publique';
const Publique = (p: Politique): MethodDecorator => SetMetadata(PUBLIQUE, p);

/** Par adresse vue par l'API ; valeurs sans source dans le TDR : décision du MOA (docs/suivi/coordination.md). */
export const POLITIQUE_ANNUAIRE: Politique = { nom: 'annuaire', capacite: 60, parSeconde: 10 };
export const POLITIQUE_COMPTE: Politique = { nom: 'compte-souverain', capacite: 30, parSeconde: 2 };

export interface OutilsVisiteurs {
  readonly CONFIG: symbol;
  readonly Exige: (p: Portee) => MethodDecorator;
  readonly contexteDe: (r: Requete) => Contexte & { principal: PrincipalJeton };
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

const enAdoption = (a: Adoption | null, applicationId: string, issuer?: string): Record<string, unknown> =>
  a === null || a.etat === 'RETIREE'
    ? { applicationId, adoptee: false }
    : {
        applicationId,
        adoptee: true,
        clientId: a.clientId,
        redirectUris: a.redirectUris,
        adopteLe: horodatage(a.adopteLe),
        // Ce que l'application doit utiliser : émetteur unique, PKCE S256 obligatoire, aucun secret de client.
        ...(issuer !== undefined ? { emetteur: issuer } : {}),
        pkce: 'S256',
        client: representationClient(a.clientId, a.redirectUris),
      };

export function creerControleurIdentiteVisiteurs(o: OutilsVisiteurs): new (config: ConfigApi) => object {
  @Controller('api/v1')
  class ControleurIdentiteVisiteurs {
    private cles: ClesEmetteur | undefined;
    constructor(@Inject(o.CONFIG) private readonly config: ConfigApi) {}

    private maintenant(): Date {
      return (this.config.horloge ?? (() => new Date()))();
    }

    private visiteurs(): ConfigVisiteurs {
      if (this.config.visiteurs === undefined)
        throw new ErreurMetier('NOT_FOUND', 404, 'identité des visiteurs inactive');
      return this.config.visiteurs;
    }

    private async exigerService(code: 'annuaire' | 'identite'): Promise<void> {
      if (!(await serviceActif(this.config.pool, code)))
        throw new ErreurMetier('SERVICE_INACTIVE', 503, 'service non activé dans cette région (SVC-13)');
    }

    // ─────────────── locataire : annuaire ───────────────

    @Get('applications/:applicationId/annuaire')
    @o.Exige('applications:lire')
    async lireAnnuaire(@Req() req: Requete, @Param('applicationId') id: string): Promise<unknown> {
      const x = o.contexteDe(req);
      const applicationId = o.identifiant(id);
      const d = await lireDeclaration(this.config.pool, x.principal.organisationId, applicationId);
      return d === null
        ? { applicationId, consentement: false }
        : {
            applicationId,
            consentement: true,
            titre: d.titre,
            categorie: d.categorie,
            motsCles: d.motsCles,
            consentiPar: d.consentiPar,
            consentiLe: horodatage(d.consentiLe),
            indexe: d.indexe,
          };
    }

    @Post('applications/:applicationId/annuaire')
    @HttpCode(200)
    @o.Exige('applications:ecrire')
    async declarerAnnuaire(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('applicationId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('declarerAnnuaireSite', corps) as {
        consentement: boolean;
        titre?: string;
        categorie?: string;
        motsCles?: string[];
      };
      const applicationId = o.identifiant(id);
      const r = await o.idempotent<Record<string, unknown>>(
        this.config,
        req,
        `declarerAnnuaireSite:${applicationId}`,
        corps,
        async (c, x) => {
          const org = x.principal.organisationId;
          if (!n.consentement) {
            await retirerAnnuaire(c, x, org, applicationId);
            return { statut: 200, reponse: { applicationId, consentement: false } };
          }
          if (n.titre === undefined || n.categorie === undefined)
            throw new ErreurMetier('VALIDATION_FAILED', 400, 'titre et catégorie requis pour consentir');
          const v = await consentirAnnuaire(c, x, org, applicationId, {
            titre: n.titre,
            categorie: n.categorie,
            motsCles: n.motsCles ?? [],
          });
          return {
            statut: 200,
            reponse: {
              applicationId,
              consentement: true,
              titre: v.titre,
              categorie: v.categorie,
              motsCles: v.motsCles,
              consentiPar: v.consentiPar,
              consentiLe: horodatage(v.consentiLe),
              indexe: v.indexe,
            },
          };
        },
      );
      return o.envoyer(rep, r);
    }

    // ─────────────── locataire : adoption du compte souverain ───────────────

    @Get('applications/:applicationId/identite-visiteurs')
    @o.Exige('applications:lire')
    async lireIdentite(@Req() req: Requete, @Param('applicationId') id: string): Promise<unknown> {
      const x = o.contexteDe(req);
      const applicationId = o.identifiant(id);
      const a = await lireAdoption(this.config.pool, x.principal.organisationId, applicationId);
      return enAdoption(a, applicationId, this.config.visiteurs?.issuer);
    }

    @Post('applications/:applicationId/identite-visiteurs')
    @HttpCode(200)
    @o.Exige('applications:ecrire')
    async configurerIdentite(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('applicationId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const n = validerCorps('configurerIdentiteVisiteurs', corps) as { adopter: boolean; redirectUris?: string[] };
      const applicationId = o.identifiant(id);
      const issuer = this.config.visiteurs?.issuer;
      const r = await o.idempotent(
        this.config,
        req,
        `configurerIdentiteVisiteurs:${applicationId}`,
        corps,
        async (c, x) => {
          const org = x.principal.organisationId;
          const a = n.adopter
            ? await adopterIdentite(c, x, org, applicationId, n.redirectUris ?? [])
            : await retirerAdoption(c, x, org, applicationId);
          return { statut: 200, reponse: enAdoption(a, applicationId, issuer) };
        },
      );
      return o.envoyer(rep, r);
    }

    // ─────────────── public : recherche ───────────────

    @Get('annuaire/recherche')
    @Publique(POLITIQUE_ANNUAIRE)
    async rechercher(@Query() q: Record<string, unknown>): Promise<unknown> {
      await this.exigerService('annuaire');
      const principal = 'public';
      const tri = 'annuaire:rang';
      const d = lirePage(
        q,
        { q: filtres.motif(/^[^\p{Cc}]{1,100}$/u), categorie: filtres.motif(/^[a-z][a-z0-9-]{1,39}$/) },
        this.config.curseurs,
        principal,
        tri,
      );
      const apres = d.position;
      const lignes = await rechercherAnnuaire(this.config.pool, {
        ...(typeof d.filtre['q'] === 'string' ? { q: d.filtre['q'] } : {}),
        ...(typeof d.filtre['categorie'] === 'string' ? { categorie: d.filtre['categorie'] } : {}),
        limite: d.limite + 1,
        ...(apres !== undefined && apres.length === 2 ? { apres: [String(apres[0]), String(apres[1])] as const } : {}),
      });
      return construirePage(
        lignes,
        d,
        this.config.curseurs,
        principal,
        tri,
        (l) => [l.rang, l.applicationId],
        (l) => ({ titre: l.titre, categorie: l.categorie, motsCles: l.motsCles, nom: l.nom, domaine: l.domaine }),
      );
    }

    // ─────────────── public : compte souverain ───────────────

    private clesEmetteur(c: ConfigVisiteurs): ClesEmetteur {
      this.cles ??= new ClesEmetteur(c.clesUrl ?? `${c.issuer}/protocol/openid-connect/certs`);
      return this.cles;
    }

    @Get('compte-souverain/connexion')
    @Publique(POLITIQUE_COMPTE)
    async connexion(@Res({ passthrough: true }) rep: FastifyReply): Promise<void> {
      const c = this.visiteurs();
      await this.exigerService('identite');
      const d = await debuterConnexionVisiteur(this.config.pool, c);
      void rep.code(302).header('location', d.adresse).header('set-cookie', temoinConnexionVisiteur(d.temoin));
    }

    @Get('compte-souverain/retour')
    @Publique(POLITIQUE_COMPTE)
    async retour(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Query() q: Record<string, unknown>,
    ): Promise<void> {
      const c = this.visiteurs();
      await this.exigerService('identite');
      const t = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
      let sujet: string;
      try {
        sujet = (
          await terminerConnexionVisiteur(
            this.config.pool,
            c,
            { code: t(q['code']), etat: t(q['state']), iss: t(q['iss']), erreur: t(q['error']) },
            lireTemoinVisiteur(req.headers.cookie, TEMOIN_CONNEXION_VISITEUR),
            {
              cles: this.clesEmetteur(c),
              ...(this.config.horloge !== undefined ? { horloge: () => this.maintenant().getTime() } : {}),
            },
          )
        ).sujet;
      } catch (e) {
        // Le motif précis reste dans le journal (sans donnée de requête) ; le visiteur reçoit un message générique.
        if (e instanceof ErreurConnexionVisiteur)
          this.config.journal?.('info', 'connexion de visiteur refusée', { motif: e.motif });
        throw e;
      }
      const temoin = await ouvrirSessionVisiteur(this.config.pool, c, sujet);
      void rep
        .code(302)
        .header('location', `${c.origine}/`)
        .header('set-cookie', [
          temoinVisiteur(temoin, c.dureeMaxS ?? DUREE_MAX_DEFAUT_S),
          effacerTemoinVisiteur(TEMOIN_CONNEXION_VISITEUR),
        ]);
    }

    private async session(req: Requete): Promise<{ c: ConfigVisiteurs; s: SessionVisiteur }> {
      const c = this.visiteurs();
      await this.exigerService('identite');
      const temoin = lireTemoinVisiteur(req.headers.cookie, TEMOIN_VISITEUR);
      if (temoin === undefined) throw new ErreurMetier('UNAUTHENTICATED', 401, 'connexion requise');
      return { c, s: await validerSessionVisiteur(this.config.pool, c, temoin, this.maintenant()) };
    }

    /** CSRF : toute écriture par témoin vient de l'origine de la console (en plus de SameSite=Strict). */
    private exigerOrigine(req: Requete, c: ConfigVisiteurs): void {
      const fetchSite = req.headers['sec-fetch-site'];
      if (req.headers.origin !== c.origine || (fetchSite !== undefined && fetchSite !== 'same-origin'))
        throw new ErreurMetier('CSRF_ORIGIN', 403, 'origine de la requête refusée');
    }

    @Get('compte-souverain/moi')
    @Publique(POLITIQUE_COMPTE)
    async moi(@Req() req: Requete): Promise<unknown> {
      const { s } = await this.session(req);
      return { compteId: s.compteId, authentifieLe: horodatage(s.authentifieLe) };
    }

    @Get('compte-souverain/export')
    @Publique(POLITIQUE_COMPTE)
    async exporter(@Req() req: Requete, @Res({ passthrough: true }) rep: FastifyReply): Promise<unknown> {
      const { c, s } = await this.session(req);
      const e = await exporterCompte(this.config.pool, s.compteId, c.admin, this.maintenant());
      void rep.header('content-disposition', 'attachment; filename="compte-souverain.json"');
      return e;
    }

    @Post('compte-souverain/actions/supprimer')
    @HttpCode(200)
    @Publique(POLITIQUE_COMPTE)
    async supprimer(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Body() corps: unknown,
    ): Promise<unknown> {
      const c0 = this.visiteurs();
      this.exigerOrigine(req, c0);
      const { c, s } = await this.session(req);
      if ((corps as { confirmation?: unknown } | null)?.confirmation !== 'SUPPRIMER')
        throw new ErreurMetier('VALIDATION_FAILED', 400, 'confirmation requise : { "confirmation": "SUPPRIMER" }');
      exigerAuthentificationRecente(s, c, this.maintenant());
      const b = await supprimerCompte(this.config.pool, s.compteId, c.admin);
      void rep.header('set-cookie', effacerTemoinVisiteur(TEMOIN_VISITEUR));
      return { supprime: true, identite: b.identite };
    }

    @Post('compte-souverain/deconnexion')
    @HttpCode(200)
    @Publique(POLITIQUE_COMPTE)
    async deconnexion(@Req() req: Requete, @Res({ passthrough: true }) rep: FastifyReply): Promise<unknown> {
      const c = this.visiteurs();
      this.exigerOrigine(req, c);
      const { s } = await this.session(req);
      await revoquerSessionVisiteur(this.config.pool, s.session);
      void rep.header('set-cookie', effacerTemoinVisiteur(TEMOIN_VISITEUR));
      const q = new URLSearchParams({ client_id: c.client, post_logout_redirect_uri: `${c.origine}/` });
      return { finSession: `${c.issuer}/protocol/openid-connect/logout?${q.toString()}` };
    }
  }
  return ControleurIdentiteVisiteurs;
}
