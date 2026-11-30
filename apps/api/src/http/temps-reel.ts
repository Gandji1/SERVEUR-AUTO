import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Redis } from 'iovalkey';
import type pg from 'pg';
import { WebSocketServer, type WebSocket } from 'ws';
import { ErreurMetier } from '../domaine/erreurs.js';
import type { EvenementPublie } from '../donnees/evenements.js';

/**
 * API-06 et ADM-10 : flux temps réel des événements d'UNE organisation (celle du jeton), ou de toute la plateforme
 * (session du panneau d'un rôle ayant `evenement.suivre` en portée globale), par WebSocket.
 *
 * - Diffusion : le publieur (modèle M3) envoie chaque événement publié sur le canal Valkey de son organisation
 *   (ADR-09) et sur celui de la plateforme ; chaque instance de l'API relaie aux connexions abonnées. Un
 *   événement de la plateforme (organisation NULL) ne va QUE sur le canal de la plateforme.
 * - Reprise : `depuis` = identifiant du dernier événement reçu ; les événements publiés de l'organisation
 *   survenus depuis (moins une marge de RECOUVREMENT_S, car l'ordre de validation peut différer de l'ordre des
 *   horodatages) sont rejoués avant le direct. Remise « au moins une fois » : le client dédoublonne par
 *   (agrégat, séquence) — contracts/src/evenements.ts, Consommateur.
 * - Contre-pression : au-delà de TAMPON_MAX octets en attente, la connexion est fermée (1013) ; le client
 *   reprend avec `depuis`. Battement toutes les BATTEMENT_MS ; connexion muette fermée.
 */
export const RECOUVREMENT_S = 120;
export const TAMPON_MAX = 1024 * 1024;
export const BATTEMENT_MS = 30_000;
export const REJEU_MAX = 5_000;
export const REJEU_PAGE = 200;
/** Flux simultanés au plus, par jeton et par organisation (S3-2). */
export const FLUX_PAR_JETON = 5;
export const FLUX_PAR_ORGANISATION = 50;

export const canalDe = (organisationId: string, espace = 'souverain'): string =>
  `${espace}:evenements:${organisationId}`;
/**
 * ADM-10 : flux de la plateforme (rôles ayant `evenement.suivre` en portée globale) — TOUS les événements, ceux
 * de la plateforme (organisation NULL) comme ceux des organisations. Clé non UUID : aucune collision possible.
 */
export const PLATEFORME = 'plateforme';

export interface MessageEvenement {
  readonly id: string;
  readonly type: string;
  /** null : événement de la plateforme (flux de la plateforme seulement). */
  readonly organisationId: string | null;
  readonly agregat: { readonly type: string; readonly id: string };
  readonly sequence: number;
  readonly survenuLe: string;
  readonly donnees: Record<string, unknown>;
}

const enMessage = (e: EvenementPublie): MessageEvenement => ({
  id: e.id,
  type: e.type,
  organisationId: e.organisationId,
  agregat: e.agregat,
  sequence: e.sequence,
  survenuLe: e.survenuLe,
  donnees: e.donnees,
});

/** À brancher comme puits du publieur : diffuse l'événement d'une organisation. */
export async function diffuser(valkey: Redis, e: EvenementPublie, espace = 'souverain'): Promise<void> {
  const brut = JSON.stringify(enMessage(e));
  if (e.organisationId !== null) await valkey.publish(canalDe(e.organisationId, espace), brut);
  await valkey.publish(canalDe(PLATEFORME, espace), brut);
}

export interface Abonne {
  /** Organisation suivie, ou PLATEFORME pour le flux de la plateforme. */
  readonly organisationId: string;
  readonly jetonId: string;
  readonly depuis?: string;
  /**
   * Revalidation du principal (jeton non révoqué ni expiré, organisation active, créateur membre) à chaque
   * battement : une révocation ou une suspension ferme le flux (1008) en moins d'un battement.
   */
  readonly revalider: () => Promise<boolean>;
}

/**
 * Relais : un seul abonné Valkey par instance ; abonnement par organisation tant qu'une connexion la suit.
 * `authentifier` reçoit la requête de mise à niveau et rend l'abonné, ou lève une erreur rendue en HTTP
 * (problème, aucune mise à niveau).
 */
export class RelaisTempsReel {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  private readonly parOrganisation = new Map<string, Set<WebSocket>>();
  private readonly vivants = new WeakSet<WebSocket>();
  private readonly revalidations = new Map<WebSocket, () => Promise<boolean>>();
  private readonly parJeton = new Map<string, number>();
  /** Connexions en cours de rejeu : le direct leur est mis en attente. */
  private readonly enRejeu = new Map<WebSocket, string[]>();
  private readonly battement: NodeJS.Timeout;

  constructor(
    private readonly pool: pg.Pool,
    private readonly abonne: Redis,
    private readonly tamponMax = TAMPON_MAX,
    private readonly espace = 'souverain',
    battementMs = BATTEMENT_MS,
  ) {
    this.abonne.on('message', (canal: string, brut: string) => {
      const org = canal.slice(`${this.espace}:evenements:`.length);
      for (const ws of this.parOrganisation.get(org) ?? []) {
        const attente = this.enRejeu.get(ws);
        if (attente !== undefined) attente.push(brut);
        else this.envoyer(ws, brut);
      }
    });
    this.battement = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (!this.vivants.has(ws)) {
          ws.terminate();
          continue;
        }
        this.vivants.delete(ws);
        ws.ping();
        const revalider = this.revalidations.get(ws);
        if (revalider !== undefined)
          void revalider()
            .catch(() => false)
            .then((valide) => {
              if (!valide) ws.close(1008, 'accès révoqué, expiré ou suspendu');
            });
      }
    }, battementMs);
    this.battement.unref();
  }

  private envoyer(ws: WebSocket, brut: string): void {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount + brut.length > this.tamponMax) {
      ws.close(1013, 'client trop lent : reprendre avec depuis');
      return;
    }
    ws.send(brut);
  }

  /** Mise à niveau d'une requête déjà authentifiée et autorisée. */
  async accepter(req: IncomingMessage, socket: Duplex, tete: Buffer, a: Abonne): Promise<void> {
    const org = a.organisationId;
    if (
      (this.parJeton.get(a.jetonId) ?? 0) >= FLUX_PAR_JETON ||
      (this.parOrganisation.get(org)?.size ?? 0) >= FLUX_PAR_ORGANISATION
    )
      throw new ErreurMetier('TOO_MANY_STREAMS', 429, 'trop de flux temps réel simultanés');
    this.parJeton.set(a.jetonId, (this.parJeton.get(a.jetonId) ?? 0) + 1);
    const liberer = (): void => {
      const n = (this.parJeton.get(a.jetonId) ?? 1) - 1;
      if (n <= 0) this.parJeton.delete(a.jetonId);
      else this.parJeton.set(a.jetonId, n);
    };
    try {
      await this.accepterSansQuota(req, socket, tete, a, liberer);
    } catch (e) {
      liberer();
      throw e;
    }
  }

  private async accepterSansQuota(
    req: IncomingMessage,
    socket: Duplex,
    tete: Buffer,
    a: Abonne,
    liberer: () => void,
  ): Promise<void> {
    const org = a.organisationId;
    let ensemble = this.parOrganisation.get(org);
    if (ensemble === undefined) {
      ensemble = new Set();
      this.parOrganisation.set(org, ensemble);
      const cree = ensemble;
      // Abonnement en échec : l'ensemble vide est retiré, sinon les connexions suivantes resteraient muettes.
      await this.abonne.subscribe(canalDe(org, this.espace)).catch((e: unknown) => {
        if (cree.size === 0 && this.parOrganisation.get(org) === cree) this.parOrganisation.delete(org);
        throw e;
      });
    }
    const suivies = ensemble;
    // Une mise à niveau refusée par le protocole ferme la socket sans rappel : la promesse est alors rejetée
    // (pas d'attente infinie) et l'organisation est désabonnée si plus personne ne la suit.
    const ws = await new Promise<WebSocket>((ok, ko) => {
      const fermee = (): void => {
        ko(new Error('mise à niveau WebSocket abandonnée'));
      };
      socket.once('close', fermee);
      this.wss.handleUpgrade(req, socket, tete, (w) => {
        socket.off('close', fermee);
        ok(w);
      });
    }).catch((e: unknown) => {
      if (suivies.size === 0 && this.parOrganisation.get(org) === suivies) {
        this.parOrganisation.delete(org);
        void this.abonne.unsubscribe(canalDe(org, this.espace)).catch(() => undefined);
      }
      throw e;
    });
    this.vivants.add(ws);
    this.revalidations.set(ws, a.revalider);
    ws.on('pong', () => {
      this.vivants.add(ws);
    });
    ws.on('message', () => {
      ws.close(1003, 'flux en lecture seule');
    });
    ws.on('close', () => {
      suivies.delete(ws);
      this.enRejeu.delete(ws);
      this.revalidations.delete(ws);
      liberer();
      if (suivies.size === 0 && this.parOrganisation.get(org) === suivies) {
        this.parOrganisation.delete(org);
        void this.abonne.unsubscribe(canalDe(org, this.espace)).catch(() => undefined);
      }
    });
    // Le direct reçu pendant le rejeu est mis en attente pour CETTE connexion, puis libéré dans l'ordre :
    // rien n'est perdu entre le rejeu et le direct (état par connexion, sans effet sur les autres).
    const enAttente: string[] = [];
    this.enRejeu.set(ws, enAttente);
    suivies.add(ws);
    try {
      // Rejeu par pages (mémoire bornée) ; il s'arrête si la connexion est fermée (client lent : 1013).
      if (a.depuis !== undefined) {
        let apres: { date: Date; id: string } | undefined;
        for (let total = 0; total < REJEU_MAX && ws.readyState === ws.OPEN;) {
          const page = await this.rejouer(org, a.depuis, apres);
          for (const m of page.messages) this.envoyer(ws, JSON.stringify(m));
          total += page.messages.length;
          if (page.lues < REJEU_PAGE || page.dernier === undefined) break;
          apres = page.dernier;
        }
      }
    } finally {
      this.enRejeu.delete(ws);
      for (const b of enAttente) this.envoyer(ws, b);
    }
  }

  private async rejouer(
    org: string,
    depuis: string,
    apres?: { date: Date; id: string },
  ): Promise<{ messages: MessageEvenement[]; lues: number; dernier?: { date: Date; id: string } }> {
    const r = await this.pool.query<{
      id: string;
      type: string;
      agregat_type: string;
      agregat_id: string;
      sequence: string;
      survenu_le: Date;
      donnees: Record<string, unknown>;
      organisation_id: string | null;
    }>(
      // Flux de la plateforme ($1 NULL) : tous les événements ; sinon, ceux de l'organisation seule.
      `SELECT e.id, e.type, e.agregat_type, e.agregat_id, e.sequence, e.survenu_le, e.donnees, e.organisation_id
         FROM evenements_sortants e
        WHERE ($1::uuid IS NULL OR e.organisation_id = $1) AND e.publie_le IS NOT NULL
          AND e.survenu_le >= (SELECT r.survenu_le - make_interval(secs => $3) FROM evenements_sortants r
                                WHERE r.id = $2 AND ($1::uuid IS NULL OR r.organisation_id = $1))
          AND ($5::timestamptz IS NULL OR (e.survenu_le, e.id) > ($5::timestamptz, $6::uuid))
        ORDER BY e.survenu_le, e.id LIMIT $4`,
      [org === PLATEFORME ? null : org, depuis, RECOUVREMENT_S, REJEU_PAGE, apres?.date ?? null, apres?.id ?? null],
    );
    const fin = r.rows.at(-1); // la pagination avance sur les lignes lues, filtrées ou non
    // Défense en profondeur : une ligne d'une autre organisation n'est jamais remise, même si le filtre SQL
    // venait à manquer ; l'organisation du message est celle de la ligne, pas celle de la connexion.
    const lignes = org === PLATEFORME ? r.rows : r.rows.filter((l) => l.organisation_id === org);
    return {
      lues: r.rows.length,
      messages: lignes.map((l) => ({
        id: l.id,
        type: l.type,
        organisationId: l.organisation_id,
        agregat: { type: l.agregat_type, id: l.agregat_id },
        sequence: Number(l.sequence),
        survenuLe: l.survenu_le.toISOString(),
        donnees: l.donnees,
      })),
      ...(fin !== undefined ? { dernier: { date: fin.survenu_le, id: fin.id } } : {}),
    };
  }

  async fermer(): Promise<void> {
    clearInterval(this.battement);
    for (const ws of this.wss.clients) ws.terminate();
    await new Promise<void>((ok) => {
      this.wss.close(() => {
        ok();
      });
    });
  }
}
