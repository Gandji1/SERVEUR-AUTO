/**
 * Registre d'usage en mémoire, de même contrat que RegistreUsagePg (tests/integration/usage-stockage.test.ts
 * éprouve ce dernier sur PostgreSQL réel) : un faux pour les essais sans base. Mêmes règles : la réservation porte
 * clé, type, échéance ; `liberer` refuse une réservation CONFIRMEE sans suppression réelle de l'objet.
 */
import type {
  EtatReservation,
  OptionsReservation,
  Plafonds,
  RegistreUsage,
  Reservation,
  ReservationPurgee,
  ResultatReservation,
} from '../../apps/api/src/donnees/usage-stockage.js';
import {
  ATTENTE_PUBLICATION_MS,
  ESSAIS_SANS_REPORT,
  REPORT_MAX_MINUTES,
} from '../../apps/api/src/donnees/usage-stockage.js';
import { FileParCle, cleDeFile } from '../../apps/api/src/domaine/file-par-cle.js';

interface Ligne extends Reservation {
  echeance: Date;
  /** Publication à achever depuis cette date (comme `a_publier_depuis` de RegistreUsagePg) ; `null` : rien à achever. */
  aPublierDepuis: Date | null;
  tentatives: number;
  prochainEssai: Date | null;
}

export interface RegistreMemoire extends RegistreUsage {
  readonly lignes: Map<string, Ligne>;
  total(): number;
}

export function registreMemoire(plafondLocataire = Number.MAX_SAFE_INTEGER): RegistreMemoire {
  const lignes = new Map<string, Ligne>();
  let n = 0;
  const file = new FileParCle();
  const total = (): number =>
    [...lignes.values()].filter((l) => l.etat !== 'LIBEREE').reduce((a, l) => a + l.octets, 0);
  return {
    lignes,
    total,
    reserver(
      locataire: string,
      application: string,
      cle: string,
      octets: number,
      p: Plafonds,
      o: OptionsReservation = {},
    ): Promise<ResultatReservation> {
      if (total() + octets > Math.min(plafondLocataire, p.locataire))
        return Promise.resolve({ refus: 'QUOTA_LOCATAIRE' });
      const id = `r${String(++n)}`;
      lignes.set(id, {
        id,
        locataire,
        application,
        cle,
        octets,
        type: o.type ?? null,
        etat: 'RESERVEE',
        chiffre: false,
        uploadId: null,
        echeance: o.echeance ?? new Date(Date.now() + 3_600_000),
        aPublierDepuis: null,
        tentatives: 0,
        prochainEssai: null,
      });
      return Promise.resolve({ reservation: id });
    },
    lire: (id: string) => Promise.resolve(lignes.get(id) ?? null),
    lireConfirmee: (locataire: string, application: string, cle: string) =>
      Promise.resolve(
        [...lignes.values()]
          .reverse()
          .find(
            (l) =>
              l.locataire === locataire && l.application === application && l.cle === cle && l.etat === 'CONFIRMEE',
          ) ?? null,
      ),
    confirmer(id: string, octets: number, chiffre = false): Promise<boolean> {
      const l = lignes.get(id);
      if (l?.etat !== 'RESERVEE' || octets <= 0 || octets > l.octets) return Promise.resolve(false);
      // Comme RegistreUsagePg : l'objet confirmé remplace celui des confirmations précédentes de la même clé.
      for (const [autre, a] of lignes)
        if (
          autre !== id &&
          a.etat === 'CONFIRMEE' &&
          a.locataire === l.locataire &&
          a.application === l.application &&
          a.cle === l.cle
        )
          lignes.set(autre, { ...a, etat: 'LIBEREE' });
      lignes.set(id, { ...l, etat: 'CONFIRMEE', octets, chiffre, aPublierDepuis: new Date() });
      return Promise.resolve(true);
    },
    lierUpload(id: string, uploadId: string): Promise<string | null> {
      const l = lignes.get(id);
      if (l?.etat !== 'RESERVEE') return Promise.resolve(null);
      const lie = l.uploadId ?? uploadId;
      lignes.set(id, { ...l, uploadId: lie });
      return Promise.resolve(lie);
    },
    liberer(id: string, objetSupprime = false): Promise<boolean> {
      const l = lignes.get(id);
      const ok: EtatReservation[] = objetSupprime ? ['RESERVEE', 'CONFIRMEE'] : ['RESERVEE'];
      if (!l || !ok.includes(l.etat)) return Promise.resolve(false);
      lignes.set(id, { ...l, etat: 'LIBEREE' });
      return Promise.resolve(true);
    },
    purgerExpirees(maintenant: Date): Promise<ReservationPurgee[]> {
      const r: ReservationPurgee[] = [];
      for (const [id, l] of lignes)
        if (l.etat === 'RESERVEE' && l.echeance.getTime() <= maintenant.getTime()) {
          lignes.set(id, { ...l, etat: 'LIBEREE', aPublierDepuis: maintenant });
          r.push({ id, locataire: l.locataire, application: l.application, cle: l.cle });
        }
      return Promise.resolve(r);
    },
    // Même contrat que RegistreUsagePg : une file par clé EN MÉMOIRE, la courante lue après l'obtention du tour.
    async publierSousVerrou(locataire, application, cle, travail, attenteMs = ATTENTE_PUBLICATION_MS): Promise<void> {
      await file.executer(cleDeFile(locataire, application, cle), attenteMs, async () => {
        const courante = [...lignes.values()]
          .reverse()
          .find(
            (l) =>
              l.locataire === locataire && l.application === application && l.cle === cle && l.etat === 'CONFIRMEE',
          );
        await travail(courante ?? null);
      });
    },
    marquerPubliee(id: string): Promise<void> {
      const l = lignes.get(id);
      if (l) lignes.set(id, { ...l, aPublierDepuis: null, tentatives: 0, prochainEssai: null });
      return Promise.resolve();
    },
    publicationsEnAttente(avant: Date, limite = 200, maintenant = new Date()): Promise<Reservation[]> {
      return Promise.resolve(
        [...lignes.values()]
          .filter(
            (l) =>
              l.aPublierDepuis !== null &&
              l.aPublierDepuis.getTime() <= avant.getTime() &&
              (l.prochainEssai === null || l.prochainEssai.getTime() <= maintenant.getTime()),
          )
          .sort(
            (x, y) =>
              x.tentatives - y.tentatives || (x.aPublierDepuis?.getTime() ?? 0) - (y.aPublierDepuis?.getTime() ?? 0),
          )
          .slice(0, limite),
      );
    },
    signalerEchecPublication(id: string, maintenant: Date): Promise<void> {
      const l = lignes.get(id);
      if (l?.aPublierDepuis !== null && l?.aPublierDepuis !== undefined) {
        const t = l.tentatives + 1;
        const minutes =
          t <= ESSAIS_SANS_REPORT ? 0 : Math.min(2 ** Math.min(t - ESSAIS_SANS_REPORT, 12), REPORT_MAX_MINUTES);
        lignes.set(id, { ...l, tentatives: t, prochainEssai: new Date(maintenant.getTime() + minutes * 60_000) });
      }
      return Promise.resolve();
    },
    autrePublicationEnCours(locataire: string, application: string, cle: string, sauf: string): Promise<boolean> {
      return Promise.resolve(
        [...lignes.values()].some(
          (l) =>
            l.id !== sauf &&
            l.locataire === locataire &&
            l.application === application &&
            l.cle === cle &&
            l.aPublierDepuis !== null,
        ),
      );
    },
  };
}
