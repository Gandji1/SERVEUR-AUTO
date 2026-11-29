import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Redis } from 'iovalkey';
import type pg from 'pg';
import { WebSocketServer, type WebSocket } from 'ws';
import type { EvenementPublie } from '../donnees/evenements.js';

/**
 * API-06 et ADM-10 : flux temps réel des événements d'UNE organisation (celle du principal), par WebSocket.
 *
 * - Diffusion : le publieur (modèle M3) envoie chaque événement publié sur le canal Valkey de son organisation
 *   (ADR-09) ; chaque instance de l'API relaie aux connexions abonnées à ce canal. Un événement de la plateforme
 *   (organisation NULL) n'est jamais diffusé.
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
export const REJEU_MAX = 10_000;

export const canalDe = (organisationId: string, espace = 'souverain'): string =>
  `${espace}:evenements:${organisationId}`;

export interface MessageEvenement {
  readonly id: string;
  readonly type: string;
  readonly organisationId: string;
  readonly agregat: { readonly type: string; readonly id: string };
  readonly sequence: number;
  readonly survenuLe: string;
  readonly donnees: Record<string, unknown>;
}

const enMessage = (e: EvenementPublie & { organisationId: string }): MessageEvenement => ({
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
  if (e.organisationId === null) return;
  await valkey.publish(
    canalDe(e.organisationId, espace),
    JSON.stringify(enMessage({ ...e, organisationId: e.organisationId })),
  );
}

export interface Abonne {
  readonly organisationId: string;
  readonly depuis?: string;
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
  /** Connexions en cours de rejeu : le direct leur est mis en attente. */
  private readonly enRejeu = new Map<WebSocket, string[]>();
  private readonly battement: NodeJS.Timeout;

  constructor(
    private readonly pool: pg.Pool,
    private readonly abonne: Redis,
    private readonly tamponMax = TAMPON_MAX,
    private readonly espace = 'souverain',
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
      }
    }, BATTEMENT_MS);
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
    let ensemble = this.parOrganisation.get(org);
    if (ensemble === undefined) {
      ensemble = new Set();
      this.parOrganisation.set(org, ensemble);
      await this.abonne.subscribe(canalDe(org, this.espace));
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
    ws.on('pong', () => {
      this.vivants.add(ws);
    });
    ws.on('message', () => {
      ws.close(1003, 'flux en lecture seule');
    });
    ws.on('close', () => {
      suivies.delete(ws);
      this.enRejeu.delete(ws);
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
      if (a.depuis !== undefined)
        for (const m of await this.rejouer(org, a.depuis)) this.envoyer(ws, JSON.stringify(m));
    } finally {
      this.enRejeu.delete(ws);
      for (const b of enAttente) this.envoyer(ws, b);
    }
  }

  private async rejouer(org: string, depuis: string): Promise<MessageEvenement[]> {
    const r = await this.pool.query<{
      id: string;
      type: string;
      agregat_type: string;
      agregat_id: string;
      sequence: string;
      survenu_le: Date;
      donnees: Record<string, unknown>;
    }>(
      `SELECT e.id, e.type, e.agregat_type, e.agregat_id, e.sequence, e.survenu_le, e.donnees
         FROM evenements_sortants e
        WHERE e.organisation_id = $1 AND e.publie_le IS NOT NULL
          AND e.survenu_le >= (SELECT r.survenu_le - make_interval(secs => $3) FROM evenements_sortants r
                                WHERE r.id = $2 AND r.organisation_id = $1)
        ORDER BY e.survenu_le, e.id LIMIT $4`,
      [org, depuis, RECOUVREMENT_S, REJEU_MAX],
    );
    return r.rows.map((l) => ({
      id: l.id,
      type: l.type,
      organisationId: org,
      agregat: { type: l.agregat_type, id: l.agregat_id },
      sequence: Number(l.sequence),
      survenuLe: l.survenu_le.toISOString(),
      donnees: l.donnees,
    }));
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
