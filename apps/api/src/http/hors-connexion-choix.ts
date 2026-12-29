/**
 * APP-17, CLI-30 — le CHOIX « hors connexion » d'une application existante (console, portail, client) :
 *
 *   GET /applications/{applicationId}/hors-connexion   choix courant lu dans le manifeste      `applications:lire`
 *   PUT /applications/{applicationId}/hors-connexion   change le choix (Idempotency-Key)       `applications:ecrire`
 *
 * Le choix est traduit en `spec.offline` par la table unique de contracts/src/hors-connexion-choix.ts, validé, journalisé
 * (avant, après). Pour un site statique, la balise d'enregistrement du service worker est ajoutée ou retirée dans les pages
 * publiées. Une application d'une autre organisation est introuvable (404). Fabrique : serveur.ts n'est touché que pour l'inscrire.
 */
import { Body, Controller, Get, HttpCode, Inject, Param, Put, Req, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { type ChoixHorsConnexion, type Manifeste } from '@souverainnet/contracts';
import { ErreurMetier } from '../domaine/erreurs.js';
import { appliquerChoixApplication, choixDuManifeste } from '../domaine/hors-connexion-choix.js';
import { appliquerEnregistrementSite } from '../domaine/site-statique.js';
import type { ConfigApi } from './serveur.js';
import type { OutilsSites } from './sites-statiques.js';
import { validerCorps } from './validation.js';

type Requete = Parameters<OutilsSites['contexteDe']>[0];

export function creerControleurChoixHorsConnexion(o: OutilsSites): new (config: ConfigApi) => object {
  @Controller('api/v1')
  class ControleurChoixHorsConnexion {
    constructor(@Inject(o.CONFIG) private readonly config: ConfigApi) {}

    @Get('applications/:applicationId/hors-connexion')
    @o.Exige('applications:lire')
    async lire(@Req() req: Requete, @Param('applicationId') id: string): Promise<ChoixHorsConnexion> {
      const x = o.contexteDe(req);
      const r = await this.config.pool.query<{ manifeste: Manifeste }>(
        'SELECT manifeste FROM applications WHERE id = $1 AND organisation_id = $2',
        [o.identifiant(id, 'APPLICATION_NOT_FOUND'), x.principal.organisationId],
      );
      const l = r.rows[0];
      if (l === undefined) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
      return choixDuManifeste(l.manifeste);
    }

    @Put('applications/:applicationId/hors-connexion')
    @HttpCode(200)
    @o.Exige('applications:ecrire')
    async modifier(
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
      @Param('applicationId') id: string,
      @Body() corps: unknown,
    ): Promise<unknown> {
      validerCorps('modifierHorsConnexionApplication', corps);
      o.identifiant(id, 'APPLICATION_NOT_FOUND');
      const q = this.config.moteur?.quotas ?? {
        memoireOctets: 2 ** 50,
        processeurMillicoeurs: 2 ** 30,
        disqueOctets: 2 ** 60,
      };
      const r = await o.idempotent(
        this.config,
        req,
        'modifierHorsConnexionApplication',
        { id, corps },
        async (c, x) => {
          const a = await appliquerChoixApplication(
            c,
            x,
            { quotas: q, registreInterne: this.config.moteur?.registreInterne ?? 'registre.internal' },
            x.principal.organisationId,
            id,
            corps,
          );
          return { statut: 200, reponse: { a } };
        },
      );
      const { a } = r.reponse;
      // Le site statique déjà publié : la balise d'enregistrement suit le choix (idempotent, rejouable).
      const st = this.config.moteur?.statique;
      if (a.classe === 'statique' && st !== undefined)
        await appliquerEnregistrementSite(st.sites, a.identifiant, a.apres.mode !== 'desactive');
      o.envoyer(rep, { ...r, reponse: a.apres });
      return a.apres;
    }
  }
  return ControleurChoixHorsConnexion;
}
