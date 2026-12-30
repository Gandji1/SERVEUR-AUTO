/**
 * T4-01, T4-02 — routes PUBLIQUES de l'accès sans installation, servies derrière le domaine d'amorçage
 * (`acces.<domaine>`, TDR §14.1) par la passerelle, qui réécrit chaque chemin public vers `/api/v1/acces/…` et n'en
 * admet aucun autre (CLI-02 : le domaine d'amorçage ne sert que l'activation, les téléchargements et la configuration
 * signée). Aucune de ces routes ne lit ni n'écrit de donnée d'un locataire.
 *
 *   GET  /acces/ouvrir/{nom}          page d'amorçage d'un site : ouverture immédiate en N0 (CLI-18, CLI-25, E-02) ;
 *                                     message exact de CLI-01 seulement au blocage ; aucune redirection ouverte (CLI-05)
 *   GET  /acces/n2/{nom}              procédure N2 (CLI-29) : le « Oui » vaut consentement à toute la procédure
 *   GET  /acces/installeurs           installateurs légers proposés (taille, SHA-256 recalculée, système recommandé)
 *   GET  /acces/installeurs/{fichier} un installateur (ou un paquet) de l'inventaire, contrôlé à la lecture ; rien d'autre
 *   GET  /acces/manifest.webmanifest, /acces/icone.svg   application web (PWA) de la page d'accès (ADR-21)
 *   GET  /acces/proposition/{nom}     proposition d'un niveau supérieur, à afficher APRÈS l'ouverture (CLI-25)
 *   GET  /acces/amorcage.json[.sig|.sha256]   fichier d'amorçage de repli, signature, empreinte (CLI-03)
 *   GET  /acces/portail               portail du réseau local (CLI-03)
 *   GET  /acces/qr.svg[?nom=]         code QR de l'adresse d'amorçage (CLI-03)
 *   GET  /acces/metrics               expirations des domaines et certificats d'amorçage (AUT-16, PKI-11)
 *   POST /acces/configuration         charge la configuration SIGNÉE des domaines publics (seule voie d'écriture)
 *
 * Contrôleur fabriqué à partir du jeton de configuration de serveur.ts (qui n'est touché que pour l'inscrire).
 */
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req, Res, SetMetadata } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  analyserNomAcces,
  decider,
  domainesActifs,
  estNomAcces,
  hoteAcces,
  PROCEDURE_N2,
  PROPOSITION_N2,
  qrEnSvg,
  RUBRIQUES_CE_QUE_CELA_INSTALLE,
  suffixesPsl,
} from '@souverainnet/contracts';
import {
  chargerConfigurationDomaines,
  decisionOuverture,
  extensionsDeclarees,
  lireConfigurationActive,
  metriquesAmorcage,
  type ConfigurationChargee,
} from '../domaine/acces.js';
import {
  fragmentProposition,
  ICONE_SVG,
  manifesteApplicationWeb,
  pageOuverture,
  pagePortail,
  pageProcedureN2,
} from '../domaine/acces-pages.js';
import { ErreurMetier } from '../domaine/erreurs.js';
import {
  detecterSysteme,
  fichierAServir,
  installeursProposables,
  presenter,
  SYSTEMES,
  type Proposition,
} from '../domaine/installeurs-acces.js';
import { transaction } from '../donnees/base.js';
import type { Politique } from './debit.js';
import { correlationDe } from './problemes.js';
import type { ConfigApi, Requete } from './serveur.js';

/**
 * Débit : par adresse VUE PAR L'API. Derrière la passerelle, c'est celle de la passerelle (trustProxy est fermé) ; la limite
 * par client est posée à la passerelle (`rate_limit` du bloc d'amorçage généré), celle-ci borne le total par passerelle.
 */
export const POLITIQUE_ACCES: Politique = { nom: 'acces', capacite: 600, parSeconde: 200 };
/** Chargement de la configuration signée : comme l'activation de secours (5 essais, puis 1 par minute). */
export const POLITIQUE_CONFIGURATION: Politique = { nom: 'acces-configuration', capacite: 5, parSeconde: 1 / 60 };
const PUBLIQUE = 'souverain:publique';
const Publique = (p: Politique): MethodDecorator => SetMetadata(PUBLIQUE, p);

const enTete = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);
const ERREURS_NOM = { NOM_INCONNU: 404, NON_CONFIGURE: 503, N0_INDISPONIBLE: 503 } as const;

export function creerControleurAcces(o: { readonly CONFIG: symbol }): new (config: ConfigApi) => object {
  @Controller('api/v1/acces')
  class ControleurAcces {
    constructor(@Inject(o.CONFIG) private readonly config: ConfigApi) {}

    private maintenant(): Date {
      return (this.config.horloge ?? (() => new Date()))();
    }

    private async configuration(): Promise<ConfigurationChargee> {
      const c = await lireConfigurationActive(this.config.pool);
      if (c === null)
        throw new ErreurMetier(
          'ACCESS_NOT_CONFIGURED',
          503,
          'aucune configuration signée des domaines publics chargée',
        );
      return c;
    }

    private page(rep: FastifyReply, html: string, csp: string, statut = 200): string {
      void rep
        .code(statut)
        .header('content-type', 'text/html; charset=utf-8')
        .header('content-security-policy', csp)
        .header('referrer-policy', 'no-referrer')
        .header('cache-control', 'no-store');
      return html;
    }

    /** Installateurs contrôlés à cet instant ; une inscription refusée (somme, taille, inventaire) est journalisée, jamais proposée. */
    private async installeurs(): Promise<Proposition> {
      const p = await installeursProposables(this.config.installeursDir);
      if (p.invalide !== undefined)
        this.config.journal?.('alerte', 'installeurs.json invalide : aucun installateur proposé', {
          raison: p.invalide,
        });
      if (p.refuses.length > 0)
        this.config.journal?.('alerte', 'installateur refusé au contrôle de la somme : non proposé', {
          fichiers: p.refuses,
        });
      return p;
    }

    private async decision(brut: string): ReturnType<typeof decisionOuverture> {
      return decisionOuverture(this.config.pool, brut);
    }

    private refuser(r: Exclude<Awaited<ReturnType<typeof decisionOuverture>>, { nom: unknown }>): never {
      if (r.refus === 'NOM_INCONNU' || r.refus === 'NON_CONFIGURE' || r.refus === 'N0_INDISPONIBLE') {
        const statut = ERREURS_NOM[r.refus];
        throw new ErreurMetier(
          statut === 404 ? 'NAME_NOT_SERVED' : 'ACCESS_UNAVAILABLE',
          statut,
          statut === 404 ? 'ce nom n’est pas servi' : `accès N0 indisponible (${r.refus})`,
        );
      }
      throw new ErreurMetier('NAME_REFUSED', 400, 'nom refusé : forme ou extension non admise');
    }

    @Get('ouvrir/:nom')
    @Publique(POLITIQUE_ACCES)
    async ouvrir(
      @Param('nom') brut: string,
      @Query('bloque') bloque: string | undefined,
      @Res({ passthrough: true }) rep: FastifyReply,
    ): Promise<string> {
      const r = await this.decision(brut);
      if ('refus' in r) this.refuser(r);
      // E-02 §2 : le critère machine du blocage est la sonde (côté page) ou l'exigence de client (non câblée : voir
      // docs/exploitation/acces-sans-installation.md) ; `?bloque=1` affiche le message d'emblée (lien de repli, essai).
      const decision = decider({
        passerelleJoignable: bloque !== '1',
        clientRequis: false,
        consentements: new Set(),
        propositionDejaFaite: false,
      });
      const p = pageOuverture({
        nom: r.nom.nom,
        cibles: r.cibles,
        bloque: decision.afficherMessage,
        autresHotes: r.hotesAmorcage,
        installeursDisponibles: (await this.installeurs()).installateurs.length > 0,
      });
      return this.page(rep, p.html, p.csp);
    }

    @Get('n2/:nom')
    @Publique(POLITIQUE_ACCES)
    async procedureN2(
      @Param('nom') brut: string,
      @Query('systeme') systeme: string | undefined,
      @Req() req: Requete,
      @Res({ passthrough: true }) rep: FastifyReply,
    ): Promise<unknown> {
      const r = await this.decision(brut);
      if ('refus' in r) this.refuser(r);
      const proposables = (await this.installeurs()).installateurs;
      const detecte = detecterSysteme(enTete(req.headers['user-agent']));
      const vue = presenter(proposables, detecte);
      void rep.header('vary', 'Accept, User-Agent');
      if ((enTete(req.headers['accept']) ?? '').includes('text/html')) {
        let choisi;
        if (systeme !== undefined) {
          // « Oui » : l'installateur du système choisi, parmi la liste contrôlée seulement (jamais un nom libre).
          choisi = vue.entrees.find((e) => e.systeme === systeme && e.fichier !== null);
          if (choisi === undefined || !(SYSTEMES as readonly string[]).includes(systeme))
            throw new ErreurMetier('INSTALLER_NOT_AVAILABLE', 404, 'aucun installateur disponible pour ce système');
        }
        const p = pageProcedureN2({
          nom: r.nom.nom,
          entrees: vue.entrees,
          recommande: vue.recommande,
          cibles: r.cibles,
          ...(choisi !== undefined ? { choisi } : {}),
        });
        return this.page(rep, p.html, p.csp);
      }
      return {
        niveau: 'N2',
        nom: r.nom.nom,
        // CLI-29 : un seul « Oui » pour toute la procédure ; chaque étape est annulable ; seules les confirmations du système paraissent.
        consentement: { porte: 'procedure_n2', etapes: PROCEDURE_N2, annulable: true },
        ceQueCelaInstalle: RUBRIQUES_CE_QUE_CELA_INSTALLE,
        // Installateurs légers contrôlés (SOUVERAIN_INSTALLEURS_DIR) ; la liste complète reste, le système recommandé n'est qu'une indication.
        installeurs: proposables.length === 0 ? [] : vue.entrees,
        systemeRecommande: proposables.length === 0 ? null : vue.recommande,
        disponible: proposables.length > 0,
        // INV-09 : l'accès sans installation reste ouvert.
        repli: r.cibles.map((c) => c.cible),
        amorcage: { fichier: '/amorcage.json', signature: '/amorcage.json.sig', empreinte: '/amorcage.json.sha256' },
      };
    }

    @Get('installeurs')
    @Publique(POLITIQUE_ACCES)
    async listerInstalleurs(@Req() req: Requete, @Res({ passthrough: true }) rep: FastifyReply): Promise<unknown> {
      const proposables = (await this.installeurs()).installateurs;
      const vue = presenter(proposables, detecterSysteme(enTete(req.headers['user-agent'])));
      void rep.header('vary', 'User-Agent').header('cache-control', 'no-store');
      return {
        disponible: proposables.length > 0,
        installeurs: proposables.length === 0 ? [] : vue.entrees,
        systemeRecommande: proposables.length === 0 ? null : vue.recommande,
      };
    }

    @Get('installeurs/:fichier')
    @Publique(POLITIQUE_ACCES)
    async installeur(@Param('fichier') nom: string, @Res({ passthrough: true }) rep: FastifyReply): Promise<Buffer> {
      // Les octets servis sont ceux qui viennent d'être contrôlés (taille et SHA-256) ; hors inventaire ou altéré : 404 net.
      const f = await fichierAServir(this.config.installeursDir, nom);
      if (f === null) {
        this.config.journal?.('alerte', 'installateur demandé introuvable ou refusé au contrôle', {
          fichier: nom.slice(0, 120),
        });
        throw new ErreurMetier('INSTALLER_NOT_AVAILABLE', 404, 'installateur introuvable');
      }
      void rep
        .header('content-type', 'application/octet-stream')
        .header('content-disposition', `attachment; filename="${f.fichier}"`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-cache')
        .header('etag', `"${f.sha256}"`)
        .header('content-length', String(f.octets.length));
      return f.octets;
    }

    /** ADR-21 : manifeste de l'application web de la page d'accès (installable, sans service worker ni cache). */
    @Get('manifest.webmanifest')
    @Publique(POLITIQUE_ACCES)
    async manifeste(@Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
      void rep
        .header('content-type', 'application/manifest+json; charset=utf-8')
        .header('cache-control', 'public, max-age=3600')
        .header('x-content-type-options', 'nosniff');
      return manifesteApplicationWeb();
    }

    @Get('icone.svg')
    @Publique(POLITIQUE_ACCES)
    async icone(@Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
      void rep
        .header('content-type', 'image/svg+xml; charset=utf-8')
        .header('cache-control', 'public, max-age=3600')
        .header('content-security-policy', "default-src 'none'; style-src 'none'")
        .header('x-content-type-options', 'nosniff');
      return ICONE_SVG;
    }

    @Get('proposition/:nom')
    @Publique(POLITIQUE_ACCES)
    async proposition(@Param('nom') brut: string): Promise<unknown> {
      const n = analyserNomAcces(brut, await extensionsDeclarees(this.config.pool));
      if (!estNomAcces(n)) throw new ErreurMetier('NAME_REFUSED', 400, 'nom refusé : forme ou extension non admise');
      return {
        niveau: 'N2',
        texte: PROPOSITION_N2.texte,
        oui: PROPOSITION_N2.oui,
        plusTard: PROPOSITION_N2.plusTard,
        lien: PROPOSITION_N2.lien,
        // CLI-25 : après l'ouverture, une seule fois par session de l'origine, sans bloquer la navigation.
        bloquante: false,
        unefoisParSession: true,
        fragment: fragmentProposition(n.nom),
      };
    }

    private async fichier(
      rep: FastifyReply,
      type: string,
      corps: (c: ConfigurationChargee) => string,
    ): Promise<string> {
      const c = await this.configuration();
      void rep
        .header('content-type', type)
        .header('cache-control', 'no-cache')
        .header('etag', `"${c.empreinte}"`)
        .header('x-content-type-options', 'nosniff');
      return corps(c);
    }

    @Get('amorcage.json')
    @Publique(POLITIQUE_ACCES)
    async amorcage(@Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
      // Octets EXACTS signés par le MOA : l'empreinte et la signature se vérifient hors ligne (CLI-03, CLI-12).
      return this.fichier(rep, 'application/json; charset=utf-8', (c) => c.contenu);
    }

    @Get('amorcage.json.sig')
    @Publique(POLITIQUE_ACCES)
    async amorcageSignature(@Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
      return this.fichier(rep, 'text/plain; charset=utf-8', (c) => `${c.signature}\n`);
    }

    @Get('amorcage.json.sha256')
    @Publique(POLITIQUE_ACCES)
    async amorcageEmpreinte(@Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
      return this.fichier(rep, 'text/plain; charset=utf-8', (c) => `${c.empreinte}  amorcage.json\n`);
    }

    @Get('portail')
    @Publique(POLITIQUE_ACCES)
    async portail(@Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
      const c = await this.configuration();
      const p = pagePortail({
        empreinte: c.empreinte,
        hotes: domainesActifs(c.configuration, 'amorcage').map((d) => hoteAcces(d.domaine)),
        qr: true,
      });
      return this.page(rep, p.html, p.csp);
    }

    @Get('qr.svg')
    @Publique(POLITIQUE_ACCES)
    async qr(@Query('nom') nom: string | undefined, @Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
      const c = await this.configuration();
      const hote = domainesActifs(c.configuration, 'amorcage')[0];
      if (hote === undefined) throw new ErreurMetier('ACCESS_UNAVAILABLE', 503, 'aucun domaine d’amorçage actif');
      let adresse = `https://${hoteAcces(hote.domaine)}/portail`;
      if (nom !== undefined) {
        // CLI-05 : l'adresse est bâtie depuis le domaine de la configuration signée et un nom VALIDÉ.
        const n = analyserNomAcces(nom, await extensionsDeclarees(this.config.pool));
        if (!estNomAcces(n)) throw new ErreurMetier('NAME_REFUSED', 400, 'nom refusé : forme ou extension non admise');
        adresse = `https://${hoteAcces(hote.domaine)}/ouvrir/${n.nom}`;
      }
      void rep.header('content-type', 'image/svg+xml; charset=utf-8').header('cache-control', 'no-cache');
      return qrEnSvg(adresse);
    }

    @Get('metrics')
    @Publique(POLITIQUE_ACCES)
    async metriques(@Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
      void rep.header('content-type', 'text/plain; version=0.0.4; charset=utf-8');
      return metriquesAmorcage(await lireConfigurationActive(this.config.pool), this.maintenant());
    }

    /** Suffixes à inscrire sur la Public Suffix List (E-01 §3) : lecture seule, pour la demande du MOA. */
    @Get('psl')
    @Publique(POLITIQUE_ACCES)
    async psl(@Res({ passthrough: true }) rep: FastifyReply): Promise<string> {
      void rep.header('content-type', 'text/plain; charset=utf-8');
      return `${suffixesPsl((await this.configuration()).configuration).join('\n')}\n`;
    }

    /**
     * Charge la configuration signée. Aucune identité d'appelant : la SIGNATURE Ed25519 d'une clé de confiance
     * (`SOUVERAIN_CLES_CONFIGURATION`) est la seule autorité ; sans clé configurée, aucun chargement (503).
     */
    @Post('configuration')
    @HttpCode(200)
    @Publique(POLITIQUE_CONFIGURATION)
    async charger(@Req() req: Requete, @Body() corps: unknown): Promise<unknown> {
      const n = corps as { contenu?: unknown; signature?: unknown } | null;
      if (
        typeof n?.contenu !== 'string' ||
        typeof n.signature !== 'string' ||
        n.contenu.length > 90_000 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(n.contenu) ||
        Object.keys(n).length !== 2
      )
        throw new ErreurMetier('VALIDATION_FAILED', 400, 'corps invalide : { contenu (base64), signature }');
      const cles = this.config.clesConfiguration;
      if (cles === undefined || cles.length === 0)
        throw new ErreurMetier(
          'CONFIG_KEYS_MISSING',
          503,
          'aucune clé de confiance configurée pour la configuration signée',
        );
      const contenu = Buffer.from(n.contenu, 'base64');
      const signature = n.signature;
      const maintenant = this.maintenant();
      const correlation = correlationDe(req.headers);
      const r = await transaction(this.config.pool, (c) =>
        chargerConfigurationDomaines(
          c,
          { auteur: 'configuration-signee:domaines', correlation, adresse: req.ip },
          { contenu, signature, cles, maintenant },
        ),
      );
      return { empreinte: r.empreinte, serie: r.serie, ecarts: r.ecarts, inchangee: r.inchangee };
    }
  }
  return ControleurAcces;
}
