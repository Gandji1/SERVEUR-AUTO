import type pg from 'pg';
import { transaction, type Client } from './base.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Usage du stockage d'objets (DAT-12), tenu côté serveur et réservé de façon atomique (migration 0030).
 * Les plafonds viennent de la configuration ; l'usage, jamais de l'appelant.
 */
export interface Plafonds {
  readonly application: number;
  readonly locataire: number;
}

export type ResultatReservation =
  { readonly reservation: string } | { readonly refus: 'QUOTA_APPLICATION' | 'QUOTA_LOCATAIRE' };

/** Durée par défaut d'une réservation non confirmée : au-delà, elle est abandonnée et son quota rendu. */
export const ECHEANCE_RESERVATION_MS = 3_600_000;

export interface OptionsReservation {
  /** Type déclaré (relu à la promotion : la clé, le type et la taille viennent de la réservation, jamais de l'appelant). */
  readonly type?: string;
  /** Échéance de la réservation ; par défaut une heure après `maintenant`. */
  readonly echeance?: Date;
}

export type EtatReservation = 'RESERVEE' | 'CONFIRMEE' | 'LIBEREE';

export interface Reservation {
  readonly id: string;
  readonly locataire: string;
  readonly application: string;
  readonly cle: string;
  /** Octets réservés ; après confirmation, octets réels. */
  readonly octets: number;
  readonly type: string | null;
  readonly etat: EtatReservation;
  readonly chiffre: boolean;
}

export interface ReservationPurgee {
  readonly id: string;
  readonly locataire: string;
  readonly application: string;
  readonly cle: string;
}

export interface RegistreUsage {
  reserver(
    locataire: string,
    application: string,
    cle: string,
    octets: number,
    plafonds: Plafonds,
    options?: OptionsReservation,
  ): Promise<ResultatReservation>;
  /** Relit une réservation (clé, type, taille, état) ; `null` si elle n'existe pas. */
  lire(reservation: string): Promise<Reservation | null>;
  /** Dernière réservation CONFIRMEE (objet servi) de cette clé pour ce locataire et cette application. */
  lireConfirmee(locataire: string, application: string, cle: string): Promise<Reservation | null>;
  /** Remplace la réservation par la taille réelle (<= réservée). `false` si elle n'est plus ouverte. */
  confirmer(reservation: string, octetsReels: number, chiffre?: boolean): Promise<boolean>;
  /**
   * Rend les octets d'une réservation ABANDONNÉE (état RESERVEE). Une réservation CONFIRMEE désigne un objet servi :
   * son quota n'est rendu que si `objetSupprime` atteste que l'objet a réellement été supprimé. Idempotent.
   * Rend `true` si des octets ont été rendus.
   */
  liberer(reservation: string, objetSupprime?: boolean): Promise<boolean>;
  /** Abandonne les réservations RESERVEE dont l'échéance est passée (horloge fournie) et rend leur quota. */
  purgerExpirees(maintenant: Date, limite?: number): Promise<ReservationPurgee[]>;
}

class RefusQuotaApplication extends Error {}

export class RegistreUsagePg implements RegistreUsage {
  constructor(private readonly pool: pg.Pool) {}

  reserver(
    locataire: string,
    application: string,
    cle: string,
    octets: number,
    plafonds: Plafonds,
    options: OptionsReservation = {},
  ): Promise<ResultatReservation> {
    if (!Number.isSafeInteger(octets) || octets <= 0) throw new RangeError('taille : entier positif');
    return this.reserverTx(locataire, application, cle, octets, plafonds, options).catch((e: unknown) => {
      if (e instanceof RefusQuotaApplication) return { refus: 'QUOTA_APPLICATION' as const };
      throw e;
    });
  }

  private reserverTx(
    locataire: string,
    application: string,
    cle: string,
    octets: number,
    plafonds: Plafonds,
    options: OptionsReservation,
  ): Promise<ResultatReservation> {
    const echeance = options.echeance ?? new Date(Date.now() + ECHEANCE_RESERVATION_MS);
    return transaction(this.pool, async (c) => {
      await c.query('INSERT INTO usage_locataire (organisation_id) VALUES ($1) ON CONFLICT DO NOTHING', [locataire]);
      await c.query(
        'INSERT INTO usage_application (organisation_id, application) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [locataire, application],
      );
      // Ordre fixe (locataire puis application) : pas d'interblocage entre envois concurrents.
      const l = await c.query(
        'UPDATE usage_locataire SET octets = octets + $2 WHERE organisation_id = $1 AND octets + $2 <= $3',
        [locataire, octets, plafonds.locataire],
      );
      if (l.rowCount !== 1) return { refus: 'QUOTA_LOCATAIRE' as const };
      const a = await c.query(
        `UPDATE usage_application SET octets = octets + $3
         WHERE organisation_id = $1 AND application = $2 AND octets + $3 <= $4`,
        [locataire, application, octets, plafonds.application],
      );
      if (a.rowCount !== 1) {
        // Le plafond du locataire déjà incrémenté doit être défait : on annule toute la transaction.
        throw new RefusQuotaApplication();
      }
      const r = await c.query<{ id: string }>(
        `INSERT INTO reservations_stockage (organisation_id, application, cle, octets, type_declare, echeance)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [locataire, application, cle, octets, options.type ?? null, echeance],
      );
      return { reservation: r.rows[0]?.id ?? '' };
    });
  }

  /** Remplace la réservation par la taille réelle (<= réservée). `false` si elle n'est plus ouverte. */
  async lire(reservation: string): Promise<Reservation | null> {
    if (!UUID.test(reservation)) return null;
    return this.selection('WHERE id = $1', [reservation]);
  }

  lireConfirmee(locataire: string, application: string, cle: string): Promise<Reservation | null> {
    return this.selection(
      `WHERE organisation_id = $1 AND application = $2 AND cle = $3 AND etat = 'CONFIRMEE'
       ORDER BY cree_le DESC, id DESC LIMIT 1`,
      [locataire, application, cle],
    );
  }

  private async selection(filtre: string, valeurs: unknown[]): Promise<Reservation | null> {
    const r = await this.pool.query<{
      id: string;
      organisation_id: string;
      application: string;
      cle: string;
      octets: string;
      type_declare: string | null;
      etat: EtatReservation;
      chiffre: boolean;
    }>(
      `SELECT id, organisation_id, application, cle, octets, type_declare, etat, chiffre
       FROM reservations_stockage ${filtre}`,
      valeurs,
    );
    const l = r.rows[0];
    if (!l) return null;
    return {
      id: l.id,
      locataire: l.organisation_id,
      application: l.application,
      cle: l.cle,
      octets: Number(l.octets),
      type: l.type_declare,
      etat: l.etat,
      chiffre: l.chiffre,
    };
  }

  confirmer(reservation: string, octetsReels: number, chiffre = false): Promise<boolean> {
    return transaction(this.pool, async (c) => {
      const r = await c.query(
        `UPDATE reservations_stockage SET etat = 'CONFIRMEE', octets = $2, chiffre = $3
         WHERE id = $1 AND etat = 'RESERVEE' AND $2 > 0 AND $2 <= octets`,
        [reservation, octetsReels, chiffre],
      );
      return r.rowCount === 1;
    });
  }

  liberer(reservation: string, objetSupprime = false): Promise<boolean> {
    return transaction(this.pool, async (c) => {
      const etats = objetSupprime ? ['RESERVEE', 'CONFIRMEE'] : ['RESERVEE'];
      const r = await c.query<{ organisation_id: string; application: string; octets: string }>(
        `UPDATE reservations_stockage SET etat = 'LIBEREE'
         WHERE id = $1 AND etat = ANY($2::text[])
         RETURNING organisation_id, application, octets`,
        [reservation, etats],
      );
      const l = r.rows[0];
      if (!l) return false;
      await this.rendre(c, l);
      return true;
    });
  }

  purgerExpirees(maintenant: Date, limite = 500): Promise<ReservationPurgee[]> {
    return transaction(this.pool, async (c) => {
      const r = await c.query<{
        id: string;
        organisation_id: string;
        application: string;
        cle: string;
        octets: string;
      }>(
        `UPDATE reservations_stockage SET etat = 'LIBEREE'
         WHERE id IN (SELECT id FROM reservations_stockage WHERE etat = 'RESERVEE' AND echeance <= $1
                      ORDER BY echeance LIMIT $2 FOR UPDATE SKIP LOCKED)
         RETURNING id, organisation_id, application, cle, octets`,
        [maintenant, limite],
      );
      for (const l of r.rows) await this.rendre(c, l);
      return r.rows.map((l) => ({ id: l.id, locataire: l.organisation_id, application: l.application, cle: l.cle }));
    });
  }

  private async rendre(c: Client, l: { organisation_id: string; application: string; octets: string }): Promise<void> {
    await c.query('UPDATE usage_locataire SET octets = octets - $2 WHERE organisation_id = $1', [
      l.organisation_id,
      l.octets,
    ]);
    await c.query('UPDATE usage_application SET octets = octets - $3 WHERE organisation_id = $1 AND application = $2', [
      l.organisation_id,
      l.application,
      l.octets,
    ]);
  }
}
