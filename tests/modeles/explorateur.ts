/**
 * Explorateur d'états exhaustif sur bornes finies (plan §6, V6) : jumeau exécutable des modèles TLA+ de
 * lab/modeles/, en attendant l'exécution de TLC. Parcours en largeur ; le premier invariant violé renvoie
 * la trace minimale qui y mène.
 */
export interface Modele<S> {
  readonly initiaux: readonly S[];
  readonly actions: Readonly<Record<string, (s: S) => readonly S[]>>;
  readonly invariants: Readonly<Record<string, (s: S) => boolean>>;
}

export interface Resultat<S> {
  readonly etats: number;
  readonly violation?: { readonly invariant: string; readonly trace: readonly { action: string; etat: S }[] };
}

export function explorer<S>(m: Modele<S>, limite = 2_000_000): Resultat<S> {
  const cle = (s: S): string => JSON.stringify(s);
  const parent = new Map<string, { de: string | null; action: string; etat: S }>();
  const file: S[] = [];
  for (const s of m.initiaux) {
    parent.set(cle(s), { de: null, action: 'Init', etat: s });
    file.push(s);
  }
  const trace = (k: string): { action: string; etat: S }[] => {
    const t: { action: string; etat: S }[] = [];
    for (let p = parent.get(k); p; p = p.de === null ? undefined : parent.get(p.de))
      t.unshift({ action: p.action, etat: p.etat });
    return t;
  };
  for (let i = 0; i < file.length; i++) {
    const s = file[i] as S;
    const k = cle(s);
    for (const [nom, inv] of Object.entries(m.invariants)) {
      if (!inv(s)) return { etats: parent.size, violation: { invariant: nom, trace: trace(k) } };
    }
    for (const [nom, action] of Object.entries(m.actions)) {
      for (const suivant of action(s)) {
        const ks = cle(suivant);
        if (!parent.has(ks)) {
          if (parent.size >= limite) throw new Error(`borne d'exploration atteinte (${String(limite)})`);
          parent.set(ks, { de: k, action: nom, etat: suivant });
          file.push(suivant);
        }
      }
    }
  }
  return { etats: parent.size };
}

/** États atteignables (pour les propriétés de vivacité sous équité faible). */
export function atteignables<S>(m: Modele<S>): S[] {
  const vus = new Map<string, S>();
  const file = [...m.initiaux];
  for (const s of file) vus.set(JSON.stringify(s), s);
  for (let i = 0; i < file.length; i++) {
    for (const action of Object.values(m.actions)) {
      for (const n of action(file[i] as S)) {
        const k = JSON.stringify(n);
        if (!vus.has(k)) {
          vus.set(k, n);
          file.push(n);
        }
      }
    }
  }
  return [...vus.values()];
}
