/**
 * ADM-13 et INV-05 : un réconciliateur applique l'état désiré (base du plan de contrôle) au système réel,
 * puis vérifie l'état réel et signale toute dérive. Idempotent : un état déjà atteint ne déclenche rien
 * (INV-07). Une erreur sur une ressource est signalée comme dérive et n'interrompt pas les autres.
 */
export interface Cible<D> {
  lireReel(cle: string): Promise<D | undefined>;
  appliquer(cle: string, desire: D): Promise<void>;
  egal(a: D, b: D): boolean;
}

export type Issue = 'conforme' | 'applique' | 'derive';

export async function reconcilier<D>(
  desires: ReadonlyMap<string, D>,
  cible: Cible<D>,
  signaler: (cle: string, desire: D, reel: D | undefined, erreur?: unknown) => void,
): Promise<Map<string, Issue>> {
  const issues = new Map<string, Issue>();
  for (const [cle, desire] of desires) {
    try {
      const avant = await cible.lireReel(cle);
      if (avant !== undefined && cible.egal(avant, desire)) {
        issues.set(cle, 'conforme');
        continue;
      }
      await cible.appliquer(cle, desire);
      const apres = await cible.lireReel(cle);
      if (apres !== undefined && cible.egal(apres, desire)) {
        issues.set(cle, 'applique');
      } else {
        signaler(cle, desire, apres);
        issues.set(cle, 'derive');
      }
    } catch (e) {
      signaler(cle, desire, undefined, e);
      issues.set(cle, 'derive');
    }
  }
  return issues;
}
