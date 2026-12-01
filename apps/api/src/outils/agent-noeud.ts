import { randomUUID } from 'node:crypto';

/**
 * CLU-07 — agent du nœud : signal de vie toutes les 10 s, inventaire joint au premier signal puis chaque heure,
 * empreinte TPM jointe à chaque signal (E-20 : un changement déclenche la quarantaine). Un signal perdu n'est pas
 * rejoué (le suivant le remplace) ; une identité révoquée (401) arrête l'agent : la machine doit être réinstallée.
 */
export const PERIODE_SIGNAL_MS = 10_000;
export const PERIODE_INVENTAIRE_MS = 3_600_000;

export interface OptionsAgent {
  readonly api: string;
  readonly identite: string;
  readonly empreinteEk: () => string;
  readonly inventaire: () => Readonly<Record<string, unknown>>;
  readonly envoyer?: typeof fetch;
  readonly maintenant?: () => number;
  readonly journal?: (message: string) => void;
}

export function demarrerAgent(o: OptionsAgent): {
  arreter: () => void;
  arrete: Promise<'revoque' | 'arrete'>;
  /** Signal en cours (pour attendre sa fin). */
  enCours: () => Promise<void>;
} {
  const envoyer = o.envoyer ?? fetch;
  const maintenant = o.maintenant ?? Date.now;
  let dernierInventaire = Number.NEGATIVE_INFINITY;
  let fin: (r: 'revoque' | 'arrete') => void = () => undefined;
  const arrete = new Promise<'revoque' | 'arrete'>((ok) => (fin = ok));
  let minuterie: ReturnType<typeof setInterval> | undefined;
  const arreter = (r: 'revoque' | 'arrete'): void => {
    if (minuterie !== undefined) clearInterval(minuterie);
    minuterie = undefined;
    fin(r);
  };
  let vol: Promise<void> = Promise.resolve();
  let enVol = false;
  const signal = async (): Promise<void> => {
    const precedent = dernierInventaire;
    const avecInventaire = maintenant() - dernierInventaire >= PERIODE_INVENTAIRE_MS;
    // Marqué à l'envoi (un seul inventaire par heure même si la réponse tarde) ; rétabli en cas d'échec.
    if (avecInventaire) dernierInventaire = maintenant();
    const corps = {
      empreinteEk: o.empreinteEk(),
      ...(avecInventaire ? { inventaire: o.inventaire() } : {}),
    };
    try {
      const r = await envoyer(`${o.api}/api/v1/agent/signal`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${o.identite}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify(corps),
      });
      if (r.status === 401) {
        o.journal?.('identité de nœud révoquée : agent arrêté (réinstallation requise)');
        arreter('revoque');
        return;
      }
      if (!r.ok && avecInventaire) dernierInventaire = precedent;
    } catch {
      if (avecInventaire) dernierInventaire = precedent;
      o.journal?.('plan de contrôle injoignable : signal perdu, nouvel essai au prochain battement');
    }
  };
  // Un seul signal en vol : un battement qui tombe pendant un envoi lent est sauté (le suivant le remplace).
  const battre = (): void => {
    if (enVol) return;
    enVol = true;
    vol = signal().finally(() => {
      enVol = false;
    });
  };
  battre();
  minuterie = setInterval(battre, PERIODE_SIGNAL_MS);
  return {
    arreter: () => {
      arreter('arrete');
    },
    arrete,
    enCours: () => vol,
  };
}
