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
 *  3. `promouvoir` : la clé de destination, le type et la taille réservée sont RELUS DANS LA RÉSERVATION (jamais
 *     fournis par l'appelant : une réservation pour « m/mien.png » ne peut pas écrire « m/victime.png ») ; taille
 *     réelle, type réel par octets magiques, exécutables, contenu actif, antivirus avec refus par défaut
 *     (deposerMedia), chiffrement si sensible, écriture dans la zone servie ; puis confirmation de l'usage et
 *     suppression de la quarantaine. Tout refus : suppression, libération du quota, trace.
 *
 * IDEMPOTENCE (INV-07) : une URL PUT reste valable jusqu'à son expiration, donc le client peut déposer de nouveau
 * en quarantaine après la promotion, ou rappeler `promouvoir`. Une réservation CONFIRMEE n'est JAMAIS rejouée :
 * l'appel rend le résultat existant, vide la quarantaine (le dépôt rejoué reste sans effet) et ne touche ni à
 * l'objet servi ni au quota. Une réservation CONFIRMEE ne se libère que par la suppression réelle de l'objet.
 *
 * PURGE : une réservation jamais promue (envoi abandonné) garde son quota jusqu'à son échéance, puis
 * `purgerReservationsAbandonnees` la libère et vide sa quarantaine (tour périodique `demarrerPurgeReservations`).
 *
 * PUBLICATION (INV-04) : la copie vers la clé servie est SÉRIALISÉE par clé (`RegistreUsage.publierSousVerrou`) et
 * ne s'effectue que si la réservation est encore la dernière CONFIRMEE : l'objet servi est celui de la dernière
 * confirmation. Une publication non attestée (arrêt entre confirmation et copie) est achevée par un rejeu client ou
 * par la réconciliation de la purge (`reconcilierPublications`).
 */
import { type AnalyseurAntivirus } from './antivirus.js';
import { preparerDepot, type DepotObjets, type RefusDepot } from './depot-medias.js';
import { type Limites, type RefusEnvoi, type TypeMedia } from './medias.js';
import { urlPresignee, type CleS3 } from './urls-presignees.js';
import {
  ECHEANCE_RESERVATION_MS,
  type Plafonds,
  type RegistreUsage,
  type Reservation,
} from '../donnees/usage-stockage.js';

type DepotsParApplication = (r: { locataire: string; application: string }) => DepotQuarantaine;

export const PREFIXE_QUARANTAINE = 'q/';
/** Clé de quarantaine d'une réservation : dérivée de la réservation seule, jamais fournie par un appelant. */
export const cleQuarantaineDe = (reservation: string): string => `${PREFIXE_QUARANTAINE}${reservation}`;

/**
 * Préfixe de PUBLICATION, dans la zone servie : l'objet contrôlé y est écrit AVANT la confirmation du quota, puis
 * copié à sa clé servie APRÈS elle. La clé servie n'est ainsi jamais écrasée (ni, a fortiori, supprimée) par une
 * promotion qui perd la course contre une purge ou une promotion concurrente. Aucune clé d'objet de l'application
 * ne peut commencer par ce préfixe (`cleObjetValide`) : il n'est jamais servi.
 */
export const PREFIXE_PUBLICATION = '_publication/';
export const clePublicationDe = (reservation: string): string => `${PREFIXE_PUBLICATION}${reservation}`;

/** Plus petite partie d'un envoi fractionné (S3) : toutes sauf la dernière. */
export const TAILLE_PARTIE_MIN = 5 * 1024 * 1024;
/** Nombre maximal de parties d'un envoi fractionné (S3). */
export const PARTIES_MAX = 10_000;

/**
 * Découpage imposé d'un envoi fractionné de `taille` octets : toutes les parties font `taillePartie` sauf la
 * dernière (le reste). La somme des parties signées vaut donc exactement la taille réservée.
 */
export function planParties(taille: number): { readonly taillePartie: number; readonly nombre: number } {
  if (!Number.isSafeInteger(taille) || taille <= 0) throw new RangeError('taille : entier positif');
  const taillePartie = Math.max(TAILLE_PARTIE_MIN, Math.ceil(taille / PARTIES_MAX));
  return { taillePartie, nombre: Math.ceil(taille / taillePartie) };
}

/** Taille exacte de la partie `n` (1 à `nombre`) ; refus (RangeError) hors de ces bornes. */
export function taillePartieAttendue(taille: number, n: number): number {
  const p = planParties(taille);
  if (!Number.isInteger(n) || n < 1 || n > p.nombre)
    throw new RangeError(`numéro de partie : entier entre 1 et ${String(p.nombre)} pour ${String(taille)} octets`);
  return n < p.nombre ? p.taillePartie : taille - (p.nombre - 1) * p.taillePartie;
}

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
  readonly evenement: 'ENVOI_PROMU' | 'ENVOI_REFUSE' | 'ENVOI_ABSENT' | 'ENVOI_ABANDONNE';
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
  /** Horloge injectée (tests) ; `echeanceMs` : durée de vie de la réservation non promue (1 h par défaut). */
  readonly maintenant?: Date;
  readonly echeanceMs?: number;
}

export type RefusDemande =
  | RefusEnvoi
  | { readonly code: 'TYPE_NON_ADMIS_DECLARE'; readonly type: string }
  | { readonly code: 'TAILLE_INVALIDE' }
  | { readonly code: 'CLE_INVALIDE' };

/**
 * Clé d'objet admise dans la zone servie : 1 à 1000 caractères sûrs, segments non vides, ni « . » ni « .. »,
 * jamais de barre initiale (aucun parcours de dossier, aucun segment ambigu pour S3).
 */
export function cleObjetValide(cle: string): boolean {
  return (
    !cle.startsWith(PREFIXE_PUBLICATION) &&
    /^[A-Za-z0-9._~/-]{1,1000}$/.test(cle) &&
    cle.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
  );
}

export interface UrlsFractionnees {
  readonly ouverture: string;
  /**
   * URL signée de la partie `numero`. REFUS (RangeError) si le numéro est hors de 1..nombre ou si `taille` n'est pas
   * la taille exacte imposée par le découpage de la réservation : une partie ne peut pas dépasser la taille réservée.
   */
  readonly partie: (identifiant: string, numero: number, taille: number) => string;
  readonly achevement: (identifiant: string) => string;
  readonly plan: { readonly taillePartie: number; readonly nombre: number };
}

export interface EnvoiAutorise {
  readonly reservation: string;
  readonly cleQuarantaine: string;
  readonly typeDeclare: TypeMedia;
  /** PUT unique (absent si fractionné). */
  readonly url?: string;
  readonly fractionne?: UrlsFractionnees;
}

/**
 * URL de l'envoi fractionné d'une réservation (ouverture, parties, achèvement) : partagée par `demanderEnvoi` et
 * par la route qui délivre l'URL d'une partie, pour que les bornes soient les mêmes partout.
 */
export function urlsFractionnees(
  acces: AccesPresigne,
  reservation: string,
  type: string,
  taille: number,
): UrlsFractionnees {
  const plan = planParties(taille);
  const base = {
    base: acces.base,
    compartiment: acces.compartimentQuarantaine,
    cle: cleQuarantaineDe(reservation),
    region: acces.region,
    acces: acces.cleQuarantaine,
    ...(acces.expireS ? { expireS: acces.expireS } : {}),
  };
  return {
    plan,
    ouverture: urlPresignee({
      ...base,
      methode: 'POST',
      parametres: { uploads: '' },
      entetes: { 'content-type': type },
    }),
    partie: (id, n, tailleDemandee) => {
      const attendue = taillePartieAttendue(taille, n);
      if (tailleDemandee !== attendue)
        throw new RangeError(`taille de la partie ${String(n)} : ${String(attendue)} octets exactement`);
      return urlPresignee({
        ...base,
        methode: 'PUT',
        parametres: { partNumber: String(n), uploadId: id },
        entetes: { 'content-length': String(attendue) },
      });
    },
    achevement: (id) => urlPresignee({ ...base, methode: 'POST', parametres: { uploadId: id } }),
  };
}

export async function demanderEnvoi(d: DemandeEnvoi): Promise<EnvoiAutorise | { readonly refus: RefusDemande }> {
  if (!Number.isSafeInteger(d.taille) || d.taille <= 0) return { refus: { code: 'TAILLE_INVALIDE' } };
  if (!cleObjetValide(d.cle)) return { refus: { code: 'CLE_INVALIDE' } };
  if (!TYPES.has(d.typeDeclare)) return { refus: { code: 'TYPE_NON_ADMIS_DECLARE', type: d.typeDeclare } };
  if (d.taille > d.fichierOctets) return { refus: { code: 'FICHIER_TROP_GRAND', limite: d.fichierOctets } };
  const echeance = new Date((d.maintenant ?? new Date()).getTime() + (d.echeanceMs ?? ECHEANCE_RESERVATION_MS));
  const r = await d.registre.reserver(d.locataire, d.application, d.cle, d.taille, d.plafonds, {
    type: d.typeDeclare,
    echeance,
  });
  if ('refus' in r)
    return {
      refus: {
        code: r.refus,
        limite: r.refus === 'QUOTA_APPLICATION' ? d.plafonds.application : d.plafonds.locataire,
      },
    };
  const cleQ = cleQuarantaineDe(r.reservation);
  const type = d.typeDeclare as TypeMedia;
  const a = d.acces;
  if (d.fractionne)
    return {
      reservation: r.reservation,
      cleQuarantaine: cleQ,
      typeDeclare: type,
      fractionne: urlsFractionnees(a, r.reservation, type, d.taille),
    };
  return {
    reservation: r.reservation,
    cleQuarantaine: cleQ,
    typeDeclare: type,
    url: urlEnvoiUnique(a, r.reservation, type, d.taille),
  };
}

/** URL PUT de l'envoi en une fois d'une réservation (content-type et content-length signés) : rejouable depuis la réservation. */
export function urlEnvoiUnique(acces: AccesPresigne, reservation: string, type: string, taille: number): string {
  return urlPresignee({
    base: acces.base,
    compartiment: acces.compartimentQuarantaine,
    cle: cleQuarantaineDe(reservation),
    region: acces.region,
    acces: acces.cleQuarantaine,
    ...(acces.expireS ? { expireS: acces.expireS } : {}),
    methode: 'PUT',
    entetes: { 'content-type': type, 'content-length': String(taille) },
  });
}

export interface DemandePromotion {
  readonly registre: RegistreUsage;
  readonly quarantaine: DepotQuarantaine;
  readonly servi: DepotQuarantaine;
  readonly analyseur: AnalyseurAntivirus | undefined;
  /** Locataire AUTHENTIFIÉ de la requête : la réservation doit lui appartenir. */
  readonly locataire: string;
  /** Application dont `servi` et `quarantaine` sont les dépôts : la réservation doit être la sienne. */
  readonly application: string;
  /**
   * Réservation à promouvoir. La clé servie, le type et la taille réservée en sont LUS (registre) : l'appelant ne
   * peut désigner ni une autre clé, ni un autre type, ni une autre taille.
   */
  readonly reservation: string;
  readonly fichierOctets: number;
  readonly typesAdmis?: readonly TypeMedia[];
  /** DAT-14 : objet sensible → chiffré avec la clé du coffre avant d'être écrit dans la zone servie. */
  readonly sensible?: boolean;
  readonly cleDonnees?: FournisseurCle;
  readonly journal?: (e: Evenement) => void;
  /** Attente maximale de la publication précédente de la même clé (`ATTENTE_PUBLICATION_MS` par défaut). */
  readonly attentePublicationMs?: number;
}

export type ResultatPromotion =
  | { readonly type: TypeMedia; readonly chiffre: boolean }
  | {
      readonly refus:
        | RefusDepot
        | {
            readonly code: 'ABSENT' | 'TAILLE_DEPASSEE' | 'CLE_ABSENTE' | 'RESERVATION_CLOSE' | 'RESERVATION_INCONNUE';
          };
    };

export async function promouvoir(d: DemandePromotion): Promise<ResultatPromotion> {
  const trace = d.journal ?? (() => undefined);
  const res = await d.registre.lire(d.reservation);
  // Une réservation d'un autre locataire est « inconnue » : aucune fuite d'existence entre locataires.
  if (res === null || res.locataire !== d.locataire || res.application !== d.application)
    return { refus: { code: 'RESERVATION_INCONNUE' } };
  const cleQ = cleQuarantaineDe(res.id);
  const cle = res.cle;
  const type = res.type;
  const dejaConfirmee = (): ResultatPromotion =>
    type !== null && TYPES.has(type)
      ? { type: type as TypeMedia, chiffre: res.chiffre }
      : { refus: { code: 'TYPE_INCONNU' } };
  // Réservation déjà confirmée : rien à refaire. Un dépôt rejoué en quarantaine (URL PUT encore valable) est
  // ignoré et effacé ; le quota n'est jamais touché. Seule une publication restée en attente (arrêt entre la
  // confirmation et l'écriture de la clé servie) s'achève ici, depuis l'objet déjà contrôlé. La publication passe
  // AVANT l'effacement de la quarantaine : une panne de ce dépôt n'empêche jamais l'achèvement.
  if (res.etat === 'CONFIRMEE') {
    await acheverPublication(d, res);
    return dejaConfirmee();
  }
  if (res.etat === 'LIBEREE') {
    await acheverPublication(d, res);
    return { refus: { code: 'RESERVATION_CLOSE' } };
  }
  const echec = async (
    refus: Extract<ResultatPromotion, { refus: unknown }>['refus'],
    evenement: Evenement['evenement'] = 'ENVOI_REFUSE',
  ): Promise<ResultatPromotion> => {
    // Suppression d'abord, libération du quota ensuite : un objet refusé ne reste ni lisible ni compté.
    await d.quarantaine.supprimer(cleQ);
    if (!(await d.registre.liberer(res.id))) {
      // Rien à libérer : une promotion concurrente a confirmé la réservation (son objet n'est pas touché) ou une
      // purge l'a close.
      const apres = await d.registre.lire(res.id);
      if (apres?.etat === 'CONFIRMEE') return { type: (apres.type ?? type) as TypeMedia, chiffre: apres.chiffre };
    }
    trace({ evenement, reservation: res.id, cle, motif: refus.code });
    return { refus };
  };
  if (type === null || !TYPES.has(type)) return echec({ code: 'TYPE_INCONNU' });
  const taille = await d.quarantaine.taille(cleQ);
  if (taille === null) return echec({ code: 'ABSENT' }, 'ENVOI_ABSENT');
  if (taille > res.octets || taille > d.fichierOctets) return echec({ code: 'TAILLE_DEPASSEE' });
  const octets = await d.quarantaine.lire(cleQ);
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
    cleChiffrement = await d.cleDonnees(res.locataire);
  }
  const r = await preparerDepot({
    analyseur: d.analyseur,
    cle,
    octets,
    typeDeclare: type,
    limites,
    ...(cleChiffrement ? { cleChiffrement } : {}),
  });
  if ('refus' in r) return echec(r.refus);
  // 1. L'objet contrôlé est écrit en PUBLICATION (clé non servie) : la clé servie n'est pas encore touchée.
  const cleP = clePublicationDe(res.id);
  await d.servi.deposer(cleP, r.aEcrire, r.type);
  // 2. Confirmation du quota (libère, dans la même transaction, l'objet précédent de cette clé).
  if (!(await d.registre.confirmer(res.id, octets.length, r.chiffre))) {
    // Perdue : la réservation a été confirmée entre-temps (promotion concurrente) ou close (purge). Dans tous
    // les cas la clé servie n'est JAMAIS supprimée : elle porte peut-être un objet confirmé (celui d'une autre
    // réservation). Seuls la quarantaine et la publication de CETTE réservation sont effacées.
    const apres = await d.registre.lire(res.id);
    if (apres?.etat === 'CONFIRMEE') {
      // La promotion concurrente a peut-être été interrompue : on achève sa publication.
      await acheverPublication(d, apres);
      return { type: r.type, chiffre: apres.chiffre };
    }
    await d.quarantaine.supprimer(cleQ);
    await d.servi.supprimer(cleP);
    return { refus: { code: 'RESERVATION_CLOSE' } };
  }
  // 3. Publication : la clé servie reçoit l'objet confirmé, puis la publication et la quarantaine sont effacées.
  await acheverPublication(d, { ...res, etat: 'CONFIRMEE' });
  trace({ evenement: 'ENVOI_PROMU', reservation: res.id, cle });
  return { type: r.type, chiffre: r.chiffre };
}

type DepotsPublication = Pick<DemandePromotion, 'registre' | 'quarantaine' | 'servi' | 'attentePublicationMs'>;
type ReservationAAcheve = Pick<Reservation, 'id' | 'locataire' | 'application' | 'cle' | 'type' | 'etat'>;

/** Nombre maximal de rétablissements de la clé servie au cours d'une même publication (au-delà : erreur, reprise ultérieure). */
const TOURS_PUBLICATION_MAX = 5;

/**
 * Achève la publication d'une réservation, dans cet ordre : (1) copie de l'objet contrôlé vers la clé servie
 * (réservation CONFIRMEE) ou effacement de sa publication (réservation close) ; (2) effacement de la quarantaine ;
 * (3) attestation dans le registre ; (4) reprise de la publication de la courante si celle-ci n'attendait que la
 * fin de cette réservation. Idempotent : chaque étape est rejouable. Une panne à l'étape 2 laisse la réservation
 * « à publier » (réconciliée par la purge) sans avoir retardé la clé servie. Rend `false` si la publication est
 * ENCORE à achever (la courante attend la fin d'une publication plus ancienne : voir `publier`).
 */
async function acheverPublication(d: DepotsPublication, res: ReservationAAcheve): Promise<boolean> {
  if (res.etat === 'CONFIRMEE') {
    if (!(await publier(d, res))) return false;
  } else await d.servi.supprimer(clePublicationDe(res.id));
  await d.quarantaine.supprimer(cleQuarantaineDe(res.id));
  await d.registre.marquerPubliee(res.id);
  // Une publication plus récente (la courante) retenait peut-être sa publication jusqu'à celle-ci : on l'achève.
  try {
    const courante = await d.registre.lireConfirmee(res.locataire, res.application, res.cle);
    if (courante !== null && courante.id !== res.id) await acheverPublication(d, courante);
  } catch {
    // Sans effet sur cette réservation, déjà achevée ; la réconciliation reprendra la courante.
  }
  return true;
}

/**
 * Copie l'objet contrôlé (zone de publication) vers sa clé servie. SÉRIALISÉ par clé dans le processus
 * (`publierSousVerrou` : file en mémoire, aucune connexion de la base tenue pendant l'écriture) ; la dernière
 * confirmée est relue APRÈS l'obtention du tour. N'écrit que si la réservation est encore la dernière confirmée :
 * sinon sa publication est périmée et simplement effacée.
 *
 * VÉRIFICATION APRÈS ÉCRITURE (INV-04) : l'exclusion ci-dessus ne vaut que dans un processus (autre réplique de
 * l'API, bascule de la base). Après chaque écriture, la dernière confirmée est relue ; si ce n'est plus l'objet
 * écrit (une confirmation plus récente a eu lieu pendant l'écriture, dont la propre écriture a pu précéder la nôtre
 * dans le dépôt), la clé est RÉTABLIE depuis la publication de la courante, jusqu'à stabilité. Pour que ce
 * rétablissement soit possible, la publication de la courante N'EST EFFACÉE qu'à condition qu'aucune autre
 * réservation de la clé n'ait de publication à achever (`autrePublicationEnCours`) : une écriture tardive ne peut
 * venir que d'une réservation encore « à publier ». Sinon elle est retenue, la réservation reste « à publier », et
 * son achèvement est repris à la fin de la dernière publication plus ancienne (ou par la réconciliation).
 * Rend `false` si la publication de cette réservation est ainsi retenue.
 */
async function publier(
  d: Pick<DemandePromotion, 'registre' | 'servi' | 'attentePublicationMs'>,
  res: Pick<Reservation, 'id' | 'locataire' | 'application' | 'cle' | 'type'>,
): Promise<boolean> {
  const cleP = clePublicationDe(res.id);
  let achevee = true;
  await d.registre.publierSousVerrou(
    res.locataire,
    res.application,
    res.cle,
    async (courante) => {
      if (courante?.id !== res.id) {
        await d.servi.supprimer(cleP); // périmée : jamais écrite
        return;
      }
      let cible: Reservation = courante;
      for (let tour = 0; ; tour++) {
        const octets = await d.servi.lire(clePublicationDe(cible.id));
        if (octets === null) break; // rien à appliquer : déjà publiée (ancien parcours) ou publication effacée
        if (cible.type !== null && TYPES.has(cible.type)) await d.servi.deposer(cible.cle, octets, cible.type);
        const apres = await d.registre.lireConfirmee(res.locataire, res.application, res.cle);
        if (apres === null || apres.id === cible.id) break;
        if (tour >= TOURS_PUBLICATION_MAX) throw new Error('publication non stabilisée : la clé change sans cesse');
        cible = apres; // une confirmation plus récente : sa publication rétablit la clé servie
      }
      if (cible.id !== res.id) {
        await d.servi.supprimer(cleP); // devenue périmée pendant l'écriture : la courante est rétablie
        return;
      }
      if (await d.registre.autrePublicationEnCours(res.locataire, res.application, res.cle, res.id)) achevee = false;
      else await d.servi.supprimer(cleP);
    },
    d.attentePublicationMs,
  );
  return achevee;
}

/** Délai de grâce avant qu'une publication non attestée soit réconciliée par la purge (une promotion en cours n'est pas disputée). */
export const GRACE_PUBLICATION_MS = 300_000;

/**
 * Réconciliation de fond : achève les publications CONFIRMEE restées en attente (arrêt du processus entre la
 * confirmation et la copie : la clé servie était absente ou ancienne) et nettoie les publications orphelines des
 * réservations closes. Rend le nombre de publications achevées. Un échec isolé (dépôt hors service, application non
 * provisionnée) laisse la ligne en attente et ne bloque pas les autres ; les lignes les moins essayées passent d'abord
 * et la reprise d'une ligne en échec répété est espacée (jusqu'à 6 h : `signalerEchecPublication`).
 * LIMITES : (1) pendant le délai de grâce (5 min) après un arrêt, la clé servie reste absente ou ancienne si le client
 * ne rejoue pas `promouvoir` (le rejeu achève aussitôt) ; (2) un dépôt servi durablement hors service laisse la ligne
 * en attente (alerte à chaque tour) ; (3) aucun balayage des objets `_publication/` sans ligne en base : la publication
 * n'est écrite qu'après la réservation, et la purge marque les réservations qu'elle ferme.
 */
export async function reconcilierPublications(
  registre: RegistreUsage,
  quarantaine: DepotsParApplication,
  servi: DepotsParApplication,
  maintenant: Date,
  graceMs = GRACE_PUBLICATION_MS,
): Promise<{ readonly achevees: number; readonly echecs: number }> {
  const attente = await registre.publicationsEnAttente(new Date(maintenant.getTime() - graceMs), undefined, maintenant);
  let achevees = 0;
  let echecs = 0;
  for (const r of attente) {
    try {
      if (await acheverPublication({ registre, quarantaine: quarantaine(r), servi: servi(r) }, r)) achevees++;
    } catch {
      echecs++;
      // Reprise espacée : une ligne en échec permanent ne reprend plus la place des lignes saines (migration 0049).
      await registre.signalerEchecPublication(r.id, maintenant).catch(() => undefined);
    }
  }
  return { achevees, echecs };
}

/**
 * Purge des réservations ABANDONNÉES (jamais promues, échéance passée) : le quota est rendu et la quarantaine
 * vidée. L'horloge est fournie par l'appelant. Rend les réservations purgées.
 */
export async function purgerReservationsAbandonnees(
  registre: RegistreUsage,
  quarantaine: (r: { locataire: string; application: string }) => DepotQuarantaine,
  maintenant: Date,
  journal?: (e: Evenement) => void,
  servi?: DepotsParApplication,
): Promise<{ readonly reservation: string; readonly cle: string }[]> {
  const purgees = await registre.purgerExpirees(maintenant);
  for (const p of purgees) {
    // Un objet resté en quarantaine ne sera jamais servi ; son effacement échoué (ou un dépôt introuvable : application
    // non provisionnée) se rattrape par la règle de cycle de vie et ne bloque pas les autres réservations du tour.
    await (async () => quarantaine(p).supprimer(cleQuarantaineDe(p.id)))().catch(() => undefined);
    // Publication laissée par une promotion interrompue avant sa confirmation : jamais servie, effacée aussi.
    if (servi !== undefined) await (async () => servi(p).supprimer(clePublicationDe(p.id)))().catch(() => undefined);
    journal?.({ evenement: 'ENVOI_ABANDONNE', reservation: p.id, cle: p.cle, motif: 'ECHEANCE' });
  }
  return purgees.map((p) => ({ reservation: p.id, cle: p.cle }));
}

/**
 * Tour de purge (sur le modèle de `tourReconciliationDns`) : ne lève jamais ; une panne part en alerte et le
 * tour suivant réessaie.
 */
export async function tourPurgeReservations(
  registre: RegistreUsage,
  quarantaine: (r: { locataire: string; application: string }) => DepotQuarantaine,
  horloge: () => Date,
  alerter: (message: string, champs: Record<string, unknown>) => void,
  servi?: DepotsParApplication,
): Promise<number | null> {
  try {
    const maintenant = horloge();
    const n = (await purgerReservationsAbandonnees(registre, quarantaine, maintenant, undefined, servi)).length;
    if (n > 0) alerter('stockage : réservations abandonnées purgées', { nombre: n });
    if (servi !== undefined) {
      const r = await reconcilierPublications(registre, quarantaine, servi, maintenant);
      if (r.achevees > 0) alerter('stockage : publications achevées par la réconciliation', { nombre: r.achevees });
      if (r.echecs > 0)
        alerter('stockage : publications non achevées, nouvel essai au prochain tour', { nombre: r.echecs });
    }
    return n;
  } catch (e) {
    alerter('stockage : purge des réservations en échec', { erreur: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/** Purge de fond : un tour toutes les `intervalleMs` (60 s par défaut), jamais deux à la fois. */
export function demarrerPurgeReservations(
  registre: RegistreUsage,
  quarantaine: (r: { locataire: string; application: string }) => DepotQuarantaine,
  alerter: (message: string, champs: Record<string, unknown>) => void,
  horloge: () => Date = () => new Date(),
  intervalleMs = 60_000,
  servi?: DepotsParApplication,
): () => Promise<void> {
  let enCours: Promise<unknown> = Promise.resolve();
  const minuterie = setInterval(() => {
    enCours = enCours.then(() => tourPurgeReservations(registre, quarantaine, horloge, alerter, servi));
  }, intervalleMs);
  minuterie.unref();
  return async () => {
    clearInterval(minuterie);
    await enCours;
  };
}

/** Accès d'une application au stockage : URL présignées de quarantaine, dépôt de quarantaine et dépôt de la zone servie. */
export interface PortesApplication {
  readonly acces: AccesPresigne;
  readonly quarantaine: DepotQuarantaine;
  readonly servi: DepotQuarantaine;
}

/** Configuration des routes de médias de l'API (DAT-10 à DAT-12, DAT-14) ; absente : les routes répondent 503. */
export interface ConfigMedias {
  readonly registre: RegistreUsage;
  readonly portes: (a: { locataire: string; application: string }) => PortesApplication;
  readonly analyseur: AnalyseurAntivirus | undefined;
  readonly plafonds: Plafonds;
  readonly fichierOctets: number;
  readonly typesAdmis?: readonly TypeMedia[];
  /** DAT-14 : tous les objets sont chiffrés avec la clé du coffre (requiert `cleDonnees`). */
  readonly sensible?: boolean;
  readonly cleDonnees?: FournisseurCle;
  /** Durée de vie d'une réservation non promue (1 h par défaut). */
  readonly echeanceMs?: number;
  /** Intervalle de la purge des réservations abandonnées (60 s par défaut ; 0 : aucun tour). */
  readonly purgeMs?: number;
  /** Attente maximale de la publication précédente de la même clé avant 503 PUBLICATION_BUSY (20 s par défaut). */
  readonly attentePublicationMs?: number;
}
