/**
 * Envoi par URL présignée, avec QUARANTAINE (DAT-10, DAT-11, DAT-12, DAT-14).
 *
 * Une URL présignée ne signe pas le contenu (urls-presignees.ts) : ce qu'un client y dépose n'est donc jamais
 * cru. Le parcours est le suivant :
 *  1. `demanderEnvoi` : type déclaré admis, taille ≤ limite du fichier, RÉSERVATION atomique du quota en base
 *     (usage calculé côté serveur) ; l'URL délivrée vise le compartiment de QUARANTAINE, à clé distincte de la
 *     zone servie, avec content-type et content-length signés (la signature impose la taille et le type annoncés) ;
 *  2. le client dépose (en une fois, ou par parties reprenables : DAT-10) ; rien n'est servi, et aucune URL de
 *     lecture de la quarantaine n'est jamais délivrée ;
 *  3. `promouvoir` : taille réelle, type réel par octets magiques, exécutables, contenu actif, antivirus avec
 *     refus par défaut (deposerMedia), chiffrement si sensible, écriture dans la zone servie ; puis confirmation
 *     de l'usage et suppression de la quarantaine. Tout refus : suppression, libération du quota, trace.
 */
import { type AnalyseurAntivirus } from './antivirus.js';
import { deposerMedia, type DepotObjets, type RefusDepot } from './depot-medias.js';
import { type Limites, type RefusEnvoi, type TypeMedia } from './medias.js';
import { urlPresignee, type CleS3 } from './urls-presignees.js';
import type { Plafonds, RegistreUsage } from '../donnees/usage-stockage.js';

export const PREFIXE_QUARANTAINE = 'q/';

const TYPES: ReadonlySet<string> = new Set<TypeMedia>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
  'video/mp4',
  'video/webm',
  'text/plain',
]);

export interface DepotQuarantaine extends DepotObjets {
  taille(cle: string): Promise<number | null>;
  supprimer(cle: string): Promise<void>;
}

export interface Evenement {
  readonly evenement: 'ENVOI_PROMU' | 'ENVOI_REFUSE' | 'ENVOI_ABSENT';
  readonly reservation: string;
  readonly cle: string;
  readonly motif?: string;
}

/** DAT-14 : clé de données du locataire, tirée du coffre par l'appelant (aucun coffre n'existe encore dans l'API). */
export type FournisseurCle = (locataire: string) => Promise<Uint8Array>;

export interface AccesPresigne {
  readonly base: string;
  readonly region: string;
  /** Compartiment de quarantaine et clé qui n'a AUCUN droit sur la zone servie. */
  readonly compartimentQuarantaine: string;
  readonly cleQuarantaine: CleS3;
  readonly expireS?: number;
}

export interface DemandeEnvoi {
  readonly registre: RegistreUsage;
  readonly acces: AccesPresigne;
  readonly locataire: string;
  readonly application: string;
  readonly cle: string;
  readonly typeDeclare: string;
  readonly taille: number;
  readonly fichierOctets: number;
  readonly plafonds: Plafonds;
  /** Envoi en parties : l'URL d'ouverture, de partie et d'achèvement sont délivrées par le serveur. */
  readonly fractionne?: boolean;
}

export type RefusDemande =
  | RefusEnvoi
  | { readonly code: 'TYPE_NON_ADMIS_DECLARE'; readonly type: string }
  | { readonly code: 'TAILLE_INVALIDE' };

export interface EnvoiAutorise {
  readonly reservation: string;
  readonly cleQuarantaine: string;
  readonly typeDeclare: TypeMedia;
  /** PUT unique (absent si fractionné). */
  readonly url?: string;
  readonly fractionne?: {
    readonly ouverture: string;
    readonly partie: (identifiant: string, numero: number, taille: number) => string;
    readonly achevement: (identifiant: string) => string;
  };
}

export async function demanderEnvoi(d: DemandeEnvoi): Promise<EnvoiAutorise | { readonly refus: RefusDemande }> {
  if (!Number.isSafeInteger(d.taille) || d.taille <= 0) return { refus: { code: 'TAILLE_INVALIDE' } };
  if (!TYPES.has(d.typeDeclare)) return { refus: { code: 'TYPE_NON_ADMIS_DECLARE', type: d.typeDeclare } };
  if (d.taille > d.fichierOctets) return { refus: { code: 'FICHIER_TROP_GRAND', limite: d.fichierOctets } };
  const r = await d.registre.reserver(d.locataire, d.application, d.cle, d.taille, d.plafonds);
  if ('refus' in r)
    return {
      refus: {
        code: r.refus,
        limite: r.refus === 'QUOTA_APPLICATION' ? d.plafonds.application : d.plafonds.locataire,
      },
    };
  const cleQ = `${PREFIXE_QUARANTAINE}${r.reservation}`;
  const type = d.typeDeclare as TypeMedia;
  const a = d.acces;
  const base = {
    base: a.base,
    compartiment: a.compartimentQuarantaine,
    cle: cleQ,
    region: a.region,
    acces: a.cleQuarantaine,
    ...(a.expireS ? { expireS: a.expireS } : {}),
  };
  if (!d.fractionne)
    return {
      reservation: r.reservation,
      cleQuarantaine: cleQ,
      typeDeclare: type,
      url: urlPresignee({
        ...base,
        methode: 'PUT',
        entetes: { 'content-type': type, 'content-length': String(d.taille) },
      }),
    };
  return {
    reservation: r.reservation,
    cleQuarantaine: cleQ,
    typeDeclare: type,
    fractionne: {
      ouverture: urlPresignee({
        ...base,
        methode: 'POST',
        parametres: { uploads: '' },
        entetes: { 'content-type': type },
      }),
      partie: (id, n, taille) =>
        urlPresignee({
          ...base,
          methode: 'PUT',
          parametres: { partNumber: String(n), uploadId: id },
          entetes: { 'content-length': String(taille) },
        }),
      achevement: (id) => urlPresignee({ ...base, methode: 'POST', parametres: { uploadId: id } }),
    },
  };
}

export interface DemandePromotion {
  readonly registre: RegistreUsage;
  readonly quarantaine: DepotQuarantaine;
  readonly servi: DepotQuarantaine;
  readonly analyseur: AnalyseurAntivirus | undefined;
  readonly locataire: string;
  readonly reservation: string;
  readonly cleQuarantaine: string;
  /** Clé dans la zone servie. */
  readonly cle: string;
  readonly typeDeclare: string;
  readonly tailleReservee: number;
  readonly fichierOctets: number;
  readonly typesAdmis?: readonly TypeMedia[];
  /** DAT-14 : objet sensible → chiffré avec la clé du coffre avant d'être écrit dans la zone servie. */
  readonly sensible?: boolean;
  readonly cleDonnees?: FournisseurCle;
  readonly journal?: (e: Evenement) => void;
}

export type ResultatPromotion =
  | { readonly type: TypeMedia; readonly chiffre: boolean }
  | {
      readonly refus:
        RefusDepot | { readonly code: 'ABSENT' | 'TAILLE_DEPASSEE' | 'CLE_ABSENTE' | 'RESERVATION_CLOSE' };
    };

export async function promouvoir(d: DemandePromotion): Promise<ResultatPromotion> {
  const trace = d.journal ?? (() => undefined);
  const echec = async (
    refus: Extract<ResultatPromotion, { refus: unknown }>['refus'],
    evenement: Evenement['evenement'] = 'ENVOI_REFUSE',
  ): Promise<ResultatPromotion> => {
    // Suppression d'abord, libération du quota ensuite : un objet refusé ne reste ni lisible ni compté.
    await d.quarantaine.supprimer(d.cleQuarantaine);
    await d.registre.liberer(d.reservation);
    trace({ evenement, reservation: d.reservation, cle: d.cle, motif: refus.code });
    return { refus };
  };
  const taille = await d.quarantaine.taille(d.cleQuarantaine);
  if (taille === null) return echec({ code: 'ABSENT' }, 'ENVOI_ABSENT');
  if (taille > d.tailleReservee || taille > d.fichierOctets) return echec({ code: 'TAILLE_DEPASSEE' });
  const octets = await d.quarantaine.lire(d.cleQuarantaine);
  if (octets === null) return echec({ code: 'ABSENT' }, 'ENVOI_ABSENT');
  const limites: Limites = {
    fichierOctets: d.fichierOctets,
    // Le quota a déjà été imposé par la réservation atomique : il n'est pas recompté d'après l'appelant.
    applicationUtiliseOctets: 0,
    applicationOctets: Number.MAX_SAFE_INTEGER,
    locataireUtiliseOctets: 0,
    locataireOctets: Number.MAX_SAFE_INTEGER,
    ...(d.typesAdmis ? { typesAdmis: d.typesAdmis } : {}),
  };
  let cleChiffrement: Uint8Array | undefined;
  if (d.sensible) {
    if (!d.cleDonnees) return echec({ code: 'CLE_ABSENTE' }); // jamais de sensible écrit en clair
    cleChiffrement = await d.cleDonnees(d.locataire);
  }
  const r = await deposerMedia({
    depot: d.servi,
    analyseur: d.analyseur,
    cle: d.cle,
    octets,
    typeDeclare: d.typeDeclare,
    limites,
    ...(cleChiffrement ? { cleChiffrement } : {}),
  });
  if ('refus' in r) return echec(r.refus);
  if (!(await d.registre.confirmer(d.reservation, octets.length))) {
    await d.servi.supprimer(d.cle);
    await d.quarantaine.supprimer(d.cleQuarantaine);
    return { refus: { code: 'RESERVATION_CLOSE' } };
  }
  await d.quarantaine.supprimer(d.cleQuarantaine);
  trace({ evenement: 'ENVOI_PROMU', reservation: d.reservation, cle: d.cle });
  return r;
}
