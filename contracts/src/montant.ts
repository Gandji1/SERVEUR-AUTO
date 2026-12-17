/**
 * PRF-04 — capacité montante réelle d'une région : lecture des sorties de `iperf3 --json`, agrégation par
 * liaison puis par région, et prise en compte à la création d'une application (plafond `limits.bandwidthMbps`,
 * E-35). Aucune valeur n'est simulée : sans mesure, la fonction le dit (« MESURE_ABSENTE »). Le dispositif de
 * mesure sur le matériel est infra/reseau/mesure-montante.sh ; ses résultats réels restent « non vérifié sur
 * matériel » tant qu'il n'a pas tourné sur les liaisons du MOA.
 *
 * Lectures retenues (à ratifier) : par série, le débit REÇU par le serveur ; par liaison, le MINIMUM des séries ; la capacité de la région est celle qui reste après
 * perte de la plus grande liaison (même logique que CLU-17), arrondie à l'entier de Mbit/s inférieur.
 */

/** Débit reçu par le serveur dans une sortie `iperf3 -c … --json` en TCP, en Mbit/s (réel, non arrondi). */
export function debitMontantIperf3(sortie: string): number {
  let doc: unknown;
  try {
    doc = JSON.parse(sortie);
  } catch {
    throw new RangeError('iperf3 : sortie JSON illisible');
  }
  if (typeof doc !== 'object' || doc === null) throw new RangeError('iperf3 : sortie JSON illisible');
  const d = doc as { error?: unknown; end?: { sum_received?: { bits_per_second?: unknown } } };
  if (d.error !== undefined) throw new RangeError('iperf3 : la mesure a échoué');
  const bps = d.end?.sum_received?.bits_per_second;
  if (typeof bps !== 'number' || !Number.isFinite(bps) || bps <= 0) throw new RangeError('iperf3 : débit absent');
  return bps / 1e6;
}

export interface MesureLiaison {
  /** Identifiant de la liaison (un opérateur, E-35 : deux liaisons par région). */
  readonly liaison: string;
  /** Sorties brutes d'iperf3, une par série ; au moins une. */
  readonly sorties: readonly string[];
}

export interface CapaciteMontante {
  readonly liaisons: readonly { readonly liaison: string; readonly mbps: number }[];
  readonly totalMbps: number;
  /** Capacité qui reste si la plus grande liaison tombe : celle que la création d'application prend en compte. */
  readonly apresPerteMbps: number;
}

export function capaciteMontanteRegion(mesures: readonly MesureLiaison[]): CapaciteMontante {
  return capaciteDepuisDebits(
    mesures.map((m) => ({ liaison: m.liaison, debitsMbps: m.sorties.map(debitMontantIperf3) })),
  );
}

/** Même agrégation à partir des débits déjà extraits (ceux que le plan de contrôle conserve, jamais la sortie brute). */
export function capaciteDepuisDebits(
  mesures: readonly { readonly liaison: string; readonly debitsMbps: readonly number[] }[],
): CapaciteMontante {
  if (mesures.length === 0) throw new RangeError('aucune liaison mesurée');
  const liaisons = mesures.map((m) => {
    if (m.debitsMbps.length === 0) throw new RangeError(`liaison ${m.liaison} : aucune série`);
    return { liaison: m.liaison, mbps: Math.floor(Math.min(...m.debitsMbps)) };
  });
  const totalMbps = liaisons.reduce((s, l) => s + l.mbps, 0);
  return { liaisons, totalMbps, apresPerteMbps: totalMbps - Math.max(...liaisons.map((l) => l.mbps)) };
}

export type DecisionDebit =
  | { readonly admis: true; readonly evalue: boolean }
  | { readonly admis: false; readonly code: 'MESURE_ABSENTE' | 'DEBIT_INSUFFISANT' };

/**
 * PRF-04 : le plafond de débit de l'application s'ajoute à ceux des applications existantes ; la somme ne
 * dépasse pas la capacité montante mesurée (borne incluse). Sans plafond déclaré, rien n'est évalué ; sans
 * mesure, la création d'une application qui en déclare un est refusée (lecture protectrice, ENG-11).
 */
export function admettreDebit(
  capaciteApresPerteMbps: number | undefined,
  plafondsExistantsMbps: readonly number[],
  nouveauMbps: number | undefined,
): DecisionDebit {
  if (nouveauMbps === undefined) return { admis: true, evalue: false };
  if (capaciteApresPerteMbps === undefined) return { admis: false, code: 'MESURE_ABSENTE' };
  const somme = plafondsExistantsMbps.reduce((s, v) => s + v, 0) + nouveauMbps;
  return somme <= capaciteApresPerteMbps ? { admis: true, evalue: true } : { admis: false, code: 'DEBIT_INSUFFISANT' };
}
