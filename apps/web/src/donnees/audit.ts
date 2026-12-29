/**
 * ADM-06 : vérification, DANS le navigateur, de la chaîne d'empreintes de l'export NDJSON du journal d'audit :
 * empreinte = SHA-256(empreinte précédente ‖ contenu scellé), la première précédente valant l'octet 0, rangs consécutifs.
 * Le serveur n'est pas cru sur parole : une entrée altérée ou retirée rompt la chaîne et le rang fautif est rendu.
 */
export interface ResultatChaine {
  readonly entrees: number;
  /** Rang de la première entrée qui rompt la chaîne ; null si la chaîne est intacte. */
  readonly rompueAu: number | null;
}

const hex = (o: ArrayBuffer): string => [...new Uint8Array(o)].map((x) => x.toString(16).padStart(2, '0')).join('');

export async function verifierJournal(ndjson: string): Promise<ResultatChaine> {
  const lignes = ndjson.split('\n').filter((l) => l.trim() !== '');
  let precedente = new Uint8Array([0]);
  let attendu = 1;
  for (const brut of lignes) {
    let e: { rang?: unknown; contenu?: unknown; empreinte?: unknown; empreintePrecedente?: unknown };
    try {
      e = JSON.parse(brut) as typeof e;
    } catch {
      return { entrees: lignes.length, rompueAu: attendu };
    }
    if (e.rang !== attendu || typeof e.contenu !== 'string' || typeof e.empreinte !== 'string')
      return { entrees: lignes.length, rompueAu: attendu };
    const precHex = [...precedente].map((x) => x.toString(16).padStart(2, '0')).join('');
    if (e.empreintePrecedente !== precHex) return { entrees: lignes.length, rompueAu: attendu };
    const corps = new TextEncoder().encode(e.contenu);
    const tout = new Uint8Array(precedente.length + corps.length);
    tout.set(precedente);
    tout.set(corps, precedente.length);
    const calcule = hex(await crypto.subtle.digest('SHA-256', tout));
    if (calcule !== e.empreinte) return { entrees: lignes.length, rompueAu: attendu };
    precedente = Uint8Array.from(calcule.match(/../g) ?? [], (h) => parseInt(h, 16));
    attendu++;
  }
  return { entrees: lignes.length, rompueAu: null };
}
