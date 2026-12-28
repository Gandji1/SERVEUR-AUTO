import type pg from 'pg';
import { transaction, type Client } from './base.js';
import { FileParCle, cleDeFile } from '../domaine/file-par-cle.js';

export { PublicationOccupee } from '../domaine/file-par-cle.js';

/** Attente maximale (ms) de la publication précédente de la même clé avant `PublicationOccupee` (503, à rejouer). */
export const ATTENTE_PUBLICATION_MS = 20_000;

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
  /** Identifiant du seul envoi fractionné autorisé pour cette réservation (`null` : aucun lié). */
  readonly uploadId: string | null;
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
  /**
   * Remplace la réservation par la taille réelle (<= réservée). `false` si elle n'est plus ouverte. Dans la MÊME
   * transaction, les réservations CONFIRMEE précédentes de la même clé (même locataire, même application) sont
   * libérées et leurs octets rendus : l'objet qu'elles comptaient est remplacé par celui-ci, l'usage compté reste
   * égal aux octets servis (jamais deux fois la même clé).
   */
  confirmer(reservation: string, octetsReels: number, chiffre?: boolean): Promise<boolean>;
  /**
   * Lie l'identifiant d'envoi fractionné de la réservation (RESERVEE seulement) : le PREMIER appel le fixe, les
   * suivants rendent l'identifiant déjà lié. `null` si la réservation n'est pas ouverte.
   */
  lierUpload(reservation: string, uploadId: string): Promise<string | null>;
  /**
   * Rend les octets d'une réservation ABANDONNÉE (état RESERVEE). Une réservation CONFIRMEE désigne un objet servi :
   * son quota n'est rendu que si `objetSupprime` atteste que l'objet a réellement été supprimé. Idempotent.
   * Rend `true` si des octets ont été rendus.
   */
  liberer(reservation: string, objetSupprime?: boolean): Promise<boolean>;
  /** Abandonne les réservations RESERVEE dont l'échéance est passée (horloge fournie) et rend leur quota. */
  purgerExpirees(maintenant: Date, limite?: number): Promise<ReservationPurgee[]>;
  /**
   * PUBLICATION d'une clé servie, SÉRIALISÉE par clé DANS LE PROCESSUS (INV-04) : `travail` s'exécute seul pour cette
   * clé (file en mémoire, aucune connexion de la base tenue : ni pendant l'attente, ni pendant l'écriture dans le dépôt)
   * et reçoit la dernière réservation CONFIRMEE de la clé, lue APRÈS l'obtention du tour. L'attente est bornée par
   * `attenteMs` (`ATTENTE_PUBLICATION_MS` par défaut) : au-delà, `PublicationOccupee`. Entre processus, aucune
   * exclusion : c'est la vérification qui suit chaque écriture (`publier`) qui ramène la clé servie à la courante.
   */
  publierSousVerrou(
    locataire: string,
    application: string,
    cle: string,
    travail: (courante: Reservation | null) => Promise<void>,
    attenteMs?: number,
  ): Promise<void>;
  /** Atteste que la publication de la réservation est achevée (copie faite, ou publication périmée effacée). Idempotent. */
  marquerPubliee(reservation: string): Promise<void>;
  /**
   * Réservations dont la publication reste à achever (confirmées, ou fermées par une purge) depuis avant `avant`
   * et dont le prochain essai (reprise après échec) est échu à `maintenant` (maintenant par défaut). Les moins
   * essayées d'abord : une ligne en échec permanent ne prive jamais une ligne saine de son tour.
   */
  publicationsEnAttente(avant: Date, limite?: number, maintenant?: Date): Promise<Reservation[]>;
  /** Consigne l'échec d'un achèvement : le prochain essai est reporté (reprise espacée, plafonnée à 6 h). */
  signalerEchecPublication(reservation: string, maintenant: Date): Promise<void>;
  /**
   * Vrai si une AUTRE réservation de la clé a une publication encore à achever : son écriture peut encore atterrir
   * (elle est alors périmée) et aura besoin de la publication de la courante pour la rétablir.
   */
  autrePublicationEnCours(locataire: string, application: string, cle: string, sauf: string): Promise<boolean>;
}

class RefusQuotaApplication extends Error {}

const SQL_CONFIRMEE = `WHERE organisation_id = $1 AND application = $2 AND cle = $3 AND etat = 'CONFIRMEE'
       ORDER BY cree_le DESC, id DESC LIMIT 1`;

/** Échecs consécutifs d'achèvement rejoués à chaque tour avant que la reprise ne soit espacée (panne passagère). */
export const ESSAIS_SANS_REPORT = 3;
/** Plafond de l'espacement des reprises (minutes) : une ligne en échec permanent est retentée au moins toutes les 6 h. */
export const REPORT_MAX_MINUTES = 360;

export class RegistreUsagePg implements RegistreUsage {
  private readonly file = new FileParCle();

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
    return this.selectionDe(this.pool, SQL_CONFIRMEE, [locataire, application, cle]);
  }

  private async selection(filtre: string, valeurs: unknown[]): Promise<Reservation | null> {
    return this.selectionDe(this.pool, filtre, valeurs);
  }

  private async selectionDe(
    q: Pick<pg.Pool, 'query'>,
    filtre: string,
    valeurs: unknown[],
  ): Promise<Reservation | null> {
    return (await this.selections(q, filtre, valeurs))[0] ?? null;
  }

  private async selections(q: Pick<pg.Pool, 'query'>, filtre: string, valeurs: unknown[]): Promise<Reservation[]> {
    const r = await q.query<{
      id: string;
      organisation_id: string;
      application: string;
      cle: string;
      octets: string;
      type_declare: string | null;
      etat: EtatReservation;
      chiffre: boolean;
      upload_id: string | null;
    }>(
      `SELECT id, organisation_id, application, cle, octets, type_declare, etat, chiffre, upload_id
       FROM reservations_stockage ${filtre}`,
      valeurs,
    );
    return r.rows.map((l) => ({
      id: l.id,
      locataire: l.organisation_id,
      application: l.application,
      cle: l.cle,
      octets: Number(l.octets),
      type: l.type_declare,
      etat: l.etat,
      chiffre: l.chiffre,
      uploadId: l.upload_id,
    }));
  }

  async publierSousVerrou(
    locataire: string,
    application: string,
    cle: string,
    travail: (courante: Reservation | null) => Promise<void>,
    attenteMs: number = ATTENTE_PUBLICATION_MS,
  ): Promise<void> {
    // Aucune connexion tenue : la file est en mémoire et la lecture de la courante est une requête isolée, faite
    // APRÈS l'obtention du tour (la publication précédente est alors achevée).
    await this.file.executer(cleDeFile(locataire, application, cle), attenteMs, async () => {
      await travail(await this.lireConfirmee(locataire, application, cle));
    });
  }

  async marquerPubliee(reservation: string): Promise<void> {
    if (!UUID.test(reservation)) return;
    await this.pool.query(
      `UPDATE reservations_stockage
       SET a_publier_depuis = NULL, tentatives_publication = 0, prochain_essai_publication = NULL WHERE id = $1`,
      [reservation],
    );
  }

  publicationsEnAttente(avant: Date, limite = 200, maintenant: Date = new Date()): Promise<Reservation[]> {
    return this.selections(
      this.pool,
      `WHERE a_publier_depuis IS NOT NULL AND a_publier_depuis <= $1
         AND (prochain_essai_publication IS NULL OR prochain_essai_publication <= $3)
       ORDER BY tentatives_publication, a_publier_depuis LIMIT $2`,
      [avant, limite, maintenant],
    );
  }

  async signalerEchecPublication(reservation: string, maintenant: Date): Promise<void> {
    if (!UUID.test(reservation)) return;
    await this.pool.query(
      `UPDATE reservations_stockage
       SET tentatives_publication = tentatives_publication + 1,
           prochain_essai_publication = $2::timestamptz
             + make_interval(mins => CASE WHEN tentatives_publication + 1 <= $3::int THEN 0
                 ELSE LEAST(power(2, LEAST(tentatives_publication + 1 - $3::int, 12))::int, $4::int) END)
       WHERE id = $1 AND a_publier_depuis IS NOT NULL`,
      [reservation, maintenant, ESSAIS_SANS_REPORT, REPORT_MAX_MINUTES],
    );
  }

  async autrePublicationEnCours(locataire: string, application: string, cle: string, sauf: string): Promise<boolean> {
    if (!UUID.test(sauf)) return false;
    const r = await this.pool.query(
      `SELECT 1 FROM reservations_stockage
       WHERE organisation_id = $1 AND application = $2 AND cle = $3 AND id <> $4 AND a_publier_depuis IS NOT NULL
       LIMIT 1`,
      [locataire, application, cle, sauf],
    );
    return r.rowCount === 1;
  }

  async lierUpload(reservation: string, uploadId: string): Promise<string | null> {
    if (!UUID.test(reservation)) return null;
    const r = await this.pool.query<{ upload_id: string }>(
      `UPDATE reservations_stockage SET upload_id = COALESCE(upload_id, $2)
       WHERE id = $1 AND etat = 'RESERVEE' RETURNING upload_id`,
      [reservation, uploadId],
    );
    return r.rows[0]?.upload_id ?? null;
  }

  confirmer(reservation: string, octetsReels: number, chiffre = false): Promise<boolean> {
    return transaction(this.pool, async (c) => {
      const r = await c.query<{ organisation_id: string; application: string; cle: string }>(
        `UPDATE reservations_stockage SET etat = 'CONFIRMEE', octets = $2, chiffre = $3, a_publier_depuis = now()
         WHERE id = $1 AND etat = 'RESERVEE' AND $2 > 0 AND $2 <= octets
         RETURNING organisation_id, application, cle`,
        [reservation, octetsReels, chiffre],
      );
      const n = r.rows[0];
      if (!n) return false;
      // L'objet confirmé REMPLACE celui des réservations CONFIRMEE précédentes de la même clé : leurs octets sont
      // rendus dans cette transaction (sinon 1000 octets servis se compteraient 2000).
      const anciennes = await c.query<{ organisation_id: string; application: string; octets: string }>(
        `UPDATE reservations_stockage SET etat = 'LIBEREE'
         WHERE organisation_id = $1 AND application = $2 AND cle = $3 AND etat = 'CONFIRMEE' AND id <> $4
         RETURNING organisation_id, application, octets`,
        [n.organisation_id, n.application, n.cle, reservation],
      );
      for (const a of anciennes.rows) await this.rendre(c, a);
      return true;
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
        `UPDATE reservations_stockage SET etat = 'LIBEREE', a_publier_depuis = $1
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
