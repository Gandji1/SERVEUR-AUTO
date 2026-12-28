import application from '../machines/application.json' with { type: 'json' };
import changement from '../machines/changement.json' with { type: 'json' };
import noeud from '../machines/noeud.json' with { type: 'json' };
import nom from '../machines/nom.json' with { type: 'json' };
import organisation from '../machines/organisation.json' with { type: 'json' };
import reconstructionQuorum from '../machines/reconstruction-quorum.json' with { type: 'json' };
import remediation from '../machines/remediation.json' with { type: 'json' };
import tache from '../machines/tache.json' with { type: 'json' };

export interface Transition {
  readonly de: readonly string[];
  readonly evenement: string;
  readonly vers: string;
  readonly garde?: string;
  readonly role?: string;
  readonly effets?: readonly string[];
}

export interface EtatMachine {
  readonly terminal: boolean;
  readonly [attribut: string]: unknown;
}

export interface DefinitionMachine {
  readonly machine: string;
  readonly version: number;
  readonly initial: string;
  readonly etats: Readonly<Record<string, EtatMachine>>;
  readonly transitions: readonly Transition[];
}

export type Resultat =
  | { readonly ok: true; readonly etat: string; readonly transition: Transition }
  | { readonly ok: false; readonly code: 'ETAT_INCONNU' | 'TRANSITION_INTERDITE'; readonly detail: string };

export const MACHINES: Readonly<
  Record<
    'nom' | 'application' | 'noeud' | 'organisation' | 'tache' | 'changement' | 'remediation' | 'reconstructionQuorum',
    DefinitionMachine
  >
> = {
  nom,
  application,
  noeud,
  organisation,
  tache,
  changement,
  remediation,
  reconstructionQuorum,
};

export function appliquer(def: DefinitionMachine, etat: string, evenement: string): Resultat {
  if (!Object.hasOwn(def.etats, etat)) {
    return { ok: false, code: 'ETAT_INCONNU', detail: `${def.machine} : état inconnu « ${etat} »` };
  }
  const candidates = def.transitions.filter((t) => t.evenement === evenement && t.de.includes(etat));
  const [transition] = candidates;
  if (transition === undefined) {
    return {
      ok: false,
      code: 'TRANSITION_INTERDITE',
      detail: `${def.machine} : « ${evenement} » interdit depuis ${etat}`,
    };
  }
  return { ok: true, etat: transition.vers, transition };
}

export function evenementsPermis(def: DefinitionMachine, etat: string): string[] {
  return [...new Set(def.transitions.filter((t) => t.de.includes(etat)).map((t) => t.evenement))].sort();
}

/** Contrôle structurel d'une définition : renvoie la liste des anomalies (vide si la machine est saine). */
export function controlerDefinition(def: DefinitionMachine): string[] {
  const anomalies: string[] = [];
  const etats = new Set(Object.keys(def.etats));
  if (!etats.has(def.initial)) anomalies.push(`initial inconnu : ${def.initial}`);
  const vus = new Set<string>();
  for (const t of def.transitions) {
    if (!etats.has(t.vers)) anomalies.push(`cible inconnue : ${t.vers}`);
    for (const d of t.de) {
      if (!etats.has(d)) anomalies.push(`origine inconnue : ${d}`);
      if (def.etats[d]?.terminal === true) anomalies.push(`transition depuis l'état terminal ${d}`);
      const cle = `${d}/${t.evenement}`;
      if (vus.has(cle)) anomalies.push(`non déterministe : ${cle}`);
      vus.add(cle);
    }
  }
  const atteints = accessibles(def, [def.initial]);
  for (const e of etats) {
    if (!atteints.has(e)) anomalies.push(`état inaccessible : ${e}`);
    const terminal = def.etats[e]?.terminal === true;
    if (!terminal && evenementsPermis(def, e).length === 0) anomalies.push(`impasse : ${e}`);
  }
  return anomalies;
}

/** États atteignables depuis un ensemble de départ. */
export function accessibles(def: DefinitionMachine, depart: readonly string[]): Set<string> {
  const vus = new Set<string>(depart);
  const pile = [...depart];
  for (let e = pile.pop(); e !== undefined; e = pile.pop()) {
    for (const t of def.transitions) {
      if (t.de.includes(e) && !vus.has(t.vers)) {
        vus.add(t.vers);
        pile.push(t.vers);
      }
    }
  }
  return vus;
}
