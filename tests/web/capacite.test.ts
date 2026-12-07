/** CLU-17 — le panneau affiche la capacité restante APRÈS perte du plus grand nœud, calculée par la règle du serveur. */
import { describe, expect, it } from 'vitest';
import {
  bilanDemonstration,
  capaciteApresPanne,
  NOEUDS,
  type Noeud,
} from '../../apps/web/src/donnees/demonstration.js';
import { t } from '../../apps/web/src/messages.js';

const n = (id: string, etat: string, memoireGo: number, utilisee: number): Noeud => ({
  id,
  nom: id,
  roles: 'wrk',
  etat,
  memoireGo,
  memoireUtiliseeGo: utilisee,
});

describe('CLU-17 — capacité affichée au panneau', () => {
  it('CLU-17 : trois nœuds actifs de 128 Go, 128 Go utilisés : 128 Go restent après perte d’un nœud', () => {
    const noeuds = [n('a', 'ACTIF', 128, 50), n('b', 'ACTIF', 128, 40), n('c', 'ACTIF', 128, 38)];
    expect(capaciteApresPanne(noeuds)).toBe(128);
  });

  it('CLU-17 : la capacité devient négative (alerte rouge) dès que la réserve ne suffit plus', () => {
    const noeuds = [n('a', 'ACTIF', 128, 100), n('b', 'ACTIF', 128, 100)];
    expect(capaciteApresPanne(noeuds)).toBe(-72);
    expect(bilanDemonstration(noeuds).insuffisante).toBe(true);
  });

  it('CLU-17 : un nœud cordonné ou inscrit ne compte pas dans la capacité', () => {
    const b = bilanDemonstration(NOEUDS);
    expect(b.memoire.utile).toBe(256 * 2 ** 30);
    expect(b.memoire.restanteApresPerte).toBe((128 - 118) * 2 ** 30);
  });

  it('CLU-17 et DAT-18 : l’alerte à 70 % est visible avant que la capacité ne soit négative', () => {
    const b = bilanDemonstration([n('a', 'ACTIF', 100, 70), n('b', 'ACTIF', 100, 0)]);
    expect(b.insuffisante).toBe(false);
    expect(b.niveau).toBe('alerte');
    expect(t('tableau.capacite.niveau.alerte')).toContain('70 %');
  });
});
