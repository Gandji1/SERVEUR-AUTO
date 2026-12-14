import type pg from 'pg';
import { transaction } from './base.js';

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

export interface RegistreUsage {
  reserver(
    locataire: string,
    application: string,
    cle: string,
    octets: number,
    plafonds: Plafonds,
  ): Promise<ResultatReservation>;
  /** Remplace la réservation par la taille réelle (<= réservée). `false` si elle n'est plus ouverte. */
  confirmer(reservation: string, octetsReels: number): Promise<boolean>;
  /** Rend les octets (réservation abandonnée, ou objet supprimé). Idempotent. */
  liberer(reservation: string): Promise<void>;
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
  ): Promise<ResultatReservation> {
    if (!Number.isSafeInteger(octets) || octets <= 0) throw new RangeError('taille : entier positif');
    return this.reserverTx(locataire, application, cle, octets, plafonds).catch((e: unknown) => {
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
  ): Promise<ResultatReservation> {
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
        'INSERT INTO reservations_stockage (organisation_id, application, cle, octets) VALUES ($1, $2, $3, $4) RETURNING id',
        [locataire, application, cle, octets],
      );
      return { reservation: r.rows[0]?.id ?? '' };
    });
  }

  confirmer(reservation: string, octetsReels: number): Promise<boolean> {
    return transaction(this.pool, async (c) => {
      const r = await c.query<{ organisation_id: string; application: string; octets: string }>(
        `UPDATE reservations_stockage SET etat = 'CONFIRMEE', octets = $2
         WHERE id = $1 AND etat = 'RESERVEE' AND $2 > 0 AND $2 <= octets
         RETURNING organisation_id, application, octets`,
        [reservation, octetsReels],
      );
      return r.rowCount === 1;
    });
  }

  liberer(reservation: string): Promise<void> {
    return transaction(this.pool, async (c) => {
      const r = await c.query<{ organisation_id: string; application: string; octets: string }>(
        `UPDATE reservations_stockage SET etat = 'LIBEREE'
         WHERE id = $1 AND etat IN ('RESERVEE', 'CONFIRMEE')
         RETURNING organisation_id, application, octets`,
        [reservation],
      );
      const l = r.rows[0];
      if (!l) return;
      await c.query('UPDATE usage_locataire SET octets = octets - $2 WHERE organisation_id = $1', [
        l.organisation_id,
        l.octets,
      ]);
      await c.query(
        'UPDATE usage_application SET octets = octets - $3 WHERE organisation_id = $1 AND application = $2',
        [l.organisation_id, l.application, l.octets],
      );
    });
  }
}
