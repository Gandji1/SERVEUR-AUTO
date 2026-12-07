/**
 * Conversions des quantités du manifeste (tailles, processeur). Module SANS dépendance : le panneau l'importe, et
 * il ne doit pas charger le validateur de schéma (compilation dynamique interdite par la politique de sécurité
 * du contenu du panneau).
 */
const UNITES: Readonly<Record<string, number>> = { Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40 };

export function octets(taille: string): number {
  const m = /^([1-9][0-9]{0,5})(Mi|Gi|Ti)$/.exec(taille);
  const unite = m?.[2] === undefined ? undefined : UNITES[m[2]];
  if (m?.[1] === undefined || unite === undefined) throw new RangeError(`taille invalide : ${taille}`);
  return Number(m[1]) * unite;
}

export function millicoeurs(cpu: string): number {
  const m = /^(?:([1-9][0-9]{0,5})m|([1-9][0-9]{0,2}))$/.exec(cpu);
  if (m?.[1] !== undefined) return Number(m[1]);
  if (m?.[2] !== undefined) return Number(m[2]) * 1000;
  throw new RangeError(`processeur invalide : ${cpu}`);
}
