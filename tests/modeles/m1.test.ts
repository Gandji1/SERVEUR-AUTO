/**
 * M1 — réservation de nom (lab/modeles/M1_reservation.tla), jumeau exécutable exhaustif sur bornes finies.
 * DNS-06 : deux demandes simultanées d'un même nom produisent un succès et un conflit.
 * INV-07 : rejouer une opération (même clé d'idempotence) ne crée ni doublon ni dégât.
 */
import { describe, expect, it } from 'vitest';
import { atteignables, explorer, type Modele } from './explorateur.js';

type Reponse = readonly [resultat: 'rien' | 'succes' | 'conflit', generation: number];
interface Etat {
  readonly detenteur: string | null;
  readonly etat: 'DISPONIBLE' | 'RESERVE' | 'ACTIF';
  readonly gen: number;
  readonly conserve: Readonly<Record<string, Reponse>>;
  readonly recu: Readonly<Record<string, Reponse>>;
  readonly rejeux: number;
}

const RIEN: Reponse = ['rien', 0];
const egal = (a: Reponse, b: Reponse): boolean => a[0] === b[0] && a[1] === b[1];

function modele(clients: readonly string[], maxRejeux: number, maxGen: number, sabotage = false): Modele<Etat> {
  const vide = Object.fromEntries(clients.map((c) => [c, RIEN])) as Record<string, Reponse>;
  const reserver = (s: Etat, c: string): Etat[] => {
    if (!egal(s.recu[c] ?? RIEN, RIEN)) return [];
    const conserve = s.conserve[c] ?? RIEN;
    if (!egal(conserve, RIEN)) return [{ ...s, recu: { ...s.recu, [c]: conserve } }];
    // Sabotage : la contrainte d'unicité est retirée — une réservation déjà prise peut être reprise.
    const libre = (s.etat === 'DISPONIBLE' && s.gen < maxGen) || (sabotage && s.etat === 'RESERVE');
    if (libre) {
      const gen = sabotage && s.etat === 'RESERVE' ? s.gen : s.gen + 1;
      const r: Reponse = ['succes', gen];
      return [
        { ...s, detenteur: c, etat: 'RESERVE', gen, conserve: { ...s.conserve, [c]: r }, recu: { ...s.recu, [c]: r } },
      ];
    }
    const r: Reponse = ['conflit', s.gen];
    return [{ ...s, conserve: { ...s.conserve, [c]: r }, recu: { ...s.recu, [c]: r } }];
  };
  return {
    initiaux: [{ detenteur: null, etat: 'DISPONIBLE', gen: 0, conserve: vide, recu: vide, rejeux: 0 }],
    actions: {
      Reserver: (s) => clients.flatMap((c) => reserver(s, c)),
      PerteDeReponse: (s) =>
        s.rejeux >= maxRejeux
          ? []
          : clients
              .filter((c) => !egal(s.recu[c] ?? RIEN, RIEN))
              .map((c) => ({ ...s, recu: { ...s.recu, [c]: RIEN }, rejeux: s.rejeux + 1 })),
      Attribuer: (s) => (s.etat === 'RESERVE' ? [{ ...s, etat: 'ACTIF' }] : []),
      Expirer: (s) => (s.etat === 'RESERVE' ? [{ ...s, etat: 'DISPONIBLE', detenteur: null }] : []),
    },
    invariants: {
      UnSeulDetenteur: (s) => (s.etat !== 'DISPONIBLE') === (s.detenteur !== null),
      SuccesUniqueParGeneration: (s) =>
        clients.every((a) =>
          clients.every((b) => {
            const ra = s.conserve[a] ?? RIEN;
            const rb = s.conserve[b] ?? RIEN;
            return !(ra[0] === 'succes' && rb[0] === 'succes' && ra[1] === rb[1]) || a === b;
          }),
        ),
      DetenteurAReussi: (s) =>
        s.etat === 'DISPONIBLE' || egal(s.conserve[s.detenteur ?? ''] ?? RIEN, ['succes', s.gen]),
      RejeuSansEffet: (s) =>
        clients.every((c) => egal(s.recu[c] ?? RIEN, RIEN) || egal(s.recu[c] ?? RIEN, s.conserve[c] ?? RIEN)),
    },
  };
}

describe('M1 — réservation de nom (DNS-06, INV-07)', () => {
  it('DNS-06 et INV-07 : aucun contre-exemple sur 3 clients, 2 rejeux, 2 générations (exploration exhaustive)', () => {
    const r = explorer(modele(['c1', 'c2', 'c3'], 2, 2));
    expect(r.violation).toBeUndefined();
    expect(r.etats).toBe(874); // espace exploré en entier ; toute modification du modèle met ce nombre à jour
  });

  it('DNS-06 : la contrainte d’unicité retirée produit un contre-exemple (invariant saboté)', () => {
    const r = explorer(modele(['c1', 'c2'], 0, 1, true));
    expect(r.violation?.invariant).toBe('SuccesUniqueParGeneration');
    expect(r.violation?.trace.map((t) => t.action)).toEqual(['Init', 'Reserver', 'Reserver']);
  });

  it('M1 vivacité : depuis tout état RESERVE atteignable, une issue (attribution ou expiration) est possible', () => {
    const m = modele(['c1', 'c2', 'c3'], 2, 2);
    const reserves = atteignables(m).filter((s) => s.etat === 'RESERVE');
    expect(reserves.length).toBeGreaterThan(0);
    for (const s of reserves) {
      expect((m.actions['Attribuer']?.(s) ?? []).length + (m.actions['Expirer']?.(s) ?? []).length).toBeGreaterThan(0);
    }
  });
});
