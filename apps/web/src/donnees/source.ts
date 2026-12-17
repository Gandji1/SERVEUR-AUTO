import { t, tSi } from '../messages.js';
import racine from '../../../../contracts/racine-publique.txt?raw';
import { controlerEtiquette } from '../../../../contracts/src/etiquette.js';
import { controlerExtension, lireRacinePublique } from '../../../../contracts/src/extensions.js';

/**
 * Source des données du panneau. Deux implantations : l'API du plan de contrôle (branchée au ticket T1-10, après
 * l'identité Keycloak T1-09) et la démonstration ci-dessous, confort du profil dev (docs/securite/verrouillage.md)
 * qui applique les MÊMES règles que l'API (contrats partagés) et garde les saisies dans ce navigateur seulement.
 */
export type EtatClient = 'ACTIVE' | 'SUSPENDUE' | 'SUPPRIMEE';
export interface Client {
  readonly id: string;
  readonly nom: string;
  readonly identifiant: string;
  readonly etat: EtatClient;
  readonly creeLe: string;
}
export interface Extension {
  readonly nom: string;
  readonly creeLe: string;
  readonly voisines: readonly string[];
}

export class RefusSaisie extends Error {
  constructor(
    readonly champ: string,
    message: string,
  ) {
    super(message);
  }
}

export interface SessionOuverte {
  readonly id: string;
  readonly creeLe: string;
  readonly derniereActivite: string;
  readonly expireMax: string;
  readonly adresse: string | null;
  readonly agent: string | null;
  readonly courante: boolean;
}

/** PRF-04 : capacité montante MESURÉE d'une région (valeurs du serveur, issues des mesures stockées). */
export interface CapaciteRegionVue {
  readonly region: string;
  readonly totalMbps: number;
  readonly apresPerteMbps: number;
  readonly liaisons: readonly { readonly liaison: string; readonly mbps: number }[];
}

/** Toutes les opérations sont asynchrones : la source API les exécute sur le serveur, qui fait foi. */
export interface Source {
  readonly nom: 'demonstration' | 'api';
  clients(): Promise<Client[]>;
  creerClient(nom: string, identifiant: string): Promise<Client>;
  /** Suspendre, réactiver, supprimer : action 202 côté serveur ; la promesse se résout une fois appliquée. */
  changerEtatClient(id: string, vers: EtatClient): Promise<void>;
  extensions(): Promise<Extension[]>;
  creerExtension(nom: string): Promise<Extension>;
  /** PRF-04 : régions mesurées (API seulement) ; une région sans mesure n'y figure pas. */
  capaciteMontante?(): Promise<CapaciteRegionVue[]>;
  /** ADM-05 : sessions du compte connecté (API seulement). */
  sessions?(): Promise<SessionOuverte[]>;
  revoquerSession?(id: string): Promise<void>;
  deconnecter?(): Promise<void>;
}

export const RACINE_PUBLIQUE = lireRacinePublique(racine);
export const VERSION_RACINE = /Version (\d+)/.exec(racine)?.[1] ?? 'inconnue';

const TRANSITIONS: Readonly<Record<EtatClient, readonly EtatClient[]>> = {
  ACTIVE: ['SUSPENDUE', 'SUPPRIMEE'],
  SUSPENDUE: ['ACTIVE', 'SUPPRIMEE'],
  SUPPRIMEE: [],
};
export const transitionsClient = (e: EtatClient): readonly EtatClient[] => TRANSITIONS[e];

/** Contrôle d'une extension pendant la saisie (même règle que le serveur, contrats partagés). */
export function verifierExtension(
  nom: string,
  existantes: readonly string[],
): { refus: string | null; voisines: readonly string[] } {
  const v = controlerExtension(nom, RACINE_PUBLIQUE, new Set(existantes));
  return { refus: v.refus === null ? null : (tSi(`etiquette.${v.refus}`) ?? v.refus), voisines: v.voisines };
}

/** Saisie d'extension ramenée à sa forme canonique (« .Benin » → « benin »). */
export const extensionSaisie = (brute: string): string => brute.trim().toLowerCase().replace(/^\./, '');

/** Identifiant proposé à partir du nom : minuscules, sans accents, tirets simples. */
export function identifiantPropose(nom: string): string {
  return nom
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '');
}

const CLE = 'souverainnet.demonstration.v1';
interface Etat {
  clients: Client[];
  extensions: Extension[];
}
const INITIAL: Etat = {
  clients: [
    {
      id: 'c1',
      nom: 'Boutique Karim',
      identifiant: 'boutique-karim',
      etat: 'ACTIVE',
      creeLe: '2026-11-20T09:12:00.000Z',
    },
    {
      id: 'c2',
      nom: 'Université du Littoral',
      identifiant: 'universite-littoral',
      etat: 'ACTIVE',
      creeLe: '2026-11-22T14:30:00.000Z',
    },
    {
      id: 'c3',
      nom: 'Mairie de Ouidah',
      identifiant: 'mairie-ouidah',
      etat: 'SUSPENDUE',
      creeLe: '2026-11-25T08:05:00.000Z',
    },
  ],
  // Décision D1 : les quatre extensions retenues (DNS-02 favorable au 2026-11-28).
  extensions: ['bni', 'afriq', 'zeta', 'souverain'].map((nom) => ({
    nom,
    creeLe: '2026-11-28T00:00:00.000Z',
    voisines: [],
  })),
};

export class SourceDemonstration implements Source {
  readonly nom = 'demonstration' as const;
  private etat: Etat;

  constructor() {
    this.etat = INITIAL;
    try {
      const brut = localStorage.getItem(CLE);
      if (brut !== null) this.etat = JSON.parse(brut) as Etat;
    } catch {
      /* stockage indisponible : la démonstration repart de l'état initial */
    }
  }

  private enregistrer(): void {
    try {
      localStorage.setItem(CLE, JSON.stringify(this.etat));
    } catch {
      /* stockage indisponible : l'état reste en mémoire pour cette visite */
    }
  }

  reinitialiser(): void {
    this.etat = INITIAL;
    this.enregistrer();
  }

  clients(): Promise<Client[]> {
    return Promise.resolve([...this.etat.clients]);
  }

  async creerClient(nom: string, identifiant: string): Promise<Client> {
    await Promise.resolve();
    const n = nom.trim();
    if (n.length < 2 || n.length > 200) throw new RefusSaisie('nom', t('saisie.nom_longueur'));
    const refus = controlerEtiquette(identifiant);
    if (refus !== null)
      throw new RefusSaisie(
        'identifiant',
        t('saisie.identifiant_refuse', { motif: tSi(`etiquette.${refus}`) ?? refus }),
      );
    if (this.etat.clients.some((c) => c.identifiant === identifiant && c.etat !== 'SUPPRIMEE'))
      throw new RefusSaisie('identifiant', t('erreur.ORGANIZATION_IDENTIFIER_TAKEN'));
    const c: Client = {
      id: crypto.randomUUID(),
      nom: n,
      identifiant,
      etat: 'ACTIVE',
      creeLe: new Date().toISOString(),
    };
    this.etat = { ...this.etat, clients: [c, ...this.etat.clients] };
    this.enregistrer();
    return c;
  }

  async changerEtatClient(id: string, vers: EtatClient): Promise<void> {
    await Promise.resolve();
    const c = this.etat.clients.find((x) => x.id === id);
    if (c === undefined) throw new RefusSaisie('client', t('saisie.client_introuvable'));
    if (!TRANSITIONS[c.etat].includes(vers))
      throw new RefusSaisie(
        'client',
        t('saisie.transition_interdite', { de: t(`etat.${c.etat}`), vers: t(`etat.${vers}`) }),
      );
    const n: Client = { ...c, etat: vers };
    this.etat = { ...this.etat, clients: this.etat.clients.map((x) => (x.id === id ? n : x)) };
    this.enregistrer();
  }

  extensions(): Promise<Extension[]> {
    return Promise.resolve([...this.etat.extensions]);
  }

  async creerExtension(brute: string): Promise<Extension> {
    await Promise.resolve();
    const nom = extensionSaisie(brute);
    const v = verifierExtension(
      nom,
      this.etat.extensions.map((e) => e.nom),
    );
    if (v.refus !== null)
      throw new RefusSaisie(
        'extension',
        t('saisie.extension_refusee', { motif: tSi(`etiquette.${v.refus}`) ?? v.refus }),
      );
    const e: Extension = { nom, creeLe: new Date().toISOString(), voisines: v.voisines };
    this.etat = { ...this.etat, extensions: [...this.etat.extensions, e] };
    this.enregistrer();
    return e;
  }
}
