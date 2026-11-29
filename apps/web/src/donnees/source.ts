import racine from '../../../../contracts/racine-publique.txt?raw';
import { controlerEtiquette } from '../../../../contracts/src/etiquette.js';
import {
  controlerExtension,
  lireRacinePublique,
  MESSAGES_REFUS_EXTENSION,
} from '../../../../contracts/src/extensions.js';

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

export interface Source {
  readonly nom: 'demonstration' | 'api';
  clients(): Client[];
  creerClient(nom: string, identifiant: string): Client;
  changerEtatClient(id: string, vers: EtatClient): Client;
  extensions(): Extension[];
  verifierExtension(nom: string): { refus: string | null; voisines: readonly string[] };
  creerExtension(nom: string): Extension;
}

export const RACINE_PUBLIQUE = lireRacinePublique(racine);
export const VERSION_RACINE = /Version (\d+)/.exec(racine)?.[1] ?? 'inconnue';

const TRANSITIONS: Readonly<Record<EtatClient, readonly EtatClient[]>> = {
  ACTIVE: ['SUSPENDUE', 'SUPPRIMEE'],
  SUSPENDUE: ['ACTIVE', 'SUPPRIMEE'],
  SUPPRIMEE: [],
};
export const transitionsClient = (e: EtatClient): readonly EtatClient[] => TRANSITIONS[e];

const MESSAGES_ETIQUETTE: Readonly<Record<string, string>> = {
  LONGUEUR: 'de 2 à 63 caractères',
  CARACTERE: 'lettres minuscules, chiffres et tirets seulement',
  TIRET_BORD: 'pas de tiret au début ni à la fin',
  DOUBLE_TIRET: 'pas de double tiret',
  SANS_LETTRE: 'au moins une lettre',
  RESERVE: 'nom réservé',
};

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

  clients(): Client[] {
    return [...this.etat.clients];
  }

  creerClient(nom: string, identifiant: string): Client {
    const n = nom.trim();
    if (n.length < 2 || n.length > 200) throw new RefusSaisie('nom', 'Le nom compte de 2 à 200 caractères.');
    const refus = controlerEtiquette(identifiant);
    if (refus !== null)
      throw new RefusSaisie('identifiant', `Identifiant refusé : ${MESSAGES_ETIQUETTE[refus] ?? refus}.`);
    if (this.etat.clients.some((c) => c.identifiant === identifiant && c.etat !== 'SUPPRIMEE'))
      throw new RefusSaisie('identifiant', 'Cet identifiant est déjà pris par un autre client.');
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

  changerEtatClient(id: string, vers: EtatClient): Client {
    const c = this.etat.clients.find((x) => x.id === id);
    if (c === undefined) throw new RefusSaisie('client', 'Client introuvable.');
    if (!TRANSITIONS[c.etat].includes(vers))
      throw new RefusSaisie('client', `Transition interdite : ${c.etat} → ${vers}.`);
    const n: Client = { ...c, etat: vers };
    this.etat = { ...this.etat, clients: this.etat.clients.map((x) => (x.id === id ? n : x)) };
    this.enregistrer();
    return n;
  }

  extensions(): Extension[] {
    return [...this.etat.extensions];
  }

  verifierExtension(nom: string): { refus: string | null; voisines: readonly string[] } {
    const v = controlerExtension(nom, RACINE_PUBLIQUE, new Set(this.etat.extensions.map((e) => e.nom)));
    return { refus: v.refus === null ? null : MESSAGES_REFUS_EXTENSION[v.refus], voisines: v.voisines };
  }

  creerExtension(brute: string): Extension {
    const nom = brute.trim().toLowerCase().replace(/^\./, '');
    const v = this.verifierExtension(nom);
    if (v.refus !== null) throw new RefusSaisie('extension', `Extension refusée : ${v.refus}.`);
    const e: Extension = { nom, creeLe: new Date().toISOString(), voisines: v.voisines };
    this.etat = { ...this.etat, extensions: [...this.etat.extensions, e] };
    this.enregistrer();
    return e;
  }
}
