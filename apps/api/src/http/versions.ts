import { ErreurMetier } from '../domaine/erreurs.js';

/**
 * API-05 : une version de l'API reste servie au moins 12 mois après l'annonce de son obsolescence. Le registre
 * ci-dessous est la seule source (INV-05) ; `controlerRegistre` refuse un retrait trop tôt, un retrait sans
 * annonce, ou une annonce sur la dernière version (elle n'aurait pas de remplaçante). Les en-têtes Deprecation
 * (RFC 9745), Sunset (RFC 8594) et Link successor-version préviennent les clients ; après le retrait : 410.
 */
export interface VersionApi {
  readonly nom: string;
  /** Date ISO (AAAA-MM-JJ). */
  readonly publiee: string;
  readonly obsolescenceAnnoncee?: string;
  readonly retrait?: string;
}

export const VERSIONS: readonly VersionApi[] = [{ nom: 'v1', publiee: '2026-11-29' }];

export const MOIS_MAINTENUS = 12;

const JOUR = /^\d{4}-\d{2}-\d{2}$/;
const date = (j: string): Date => new Date(`${j}T00:00:00Z`);
function plusMois(d: Date, mois: number): Date {
  const r = new Date(d);
  r.setUTCMonth(r.getUTCMonth() + mois);
  return r;
}

export function controlerRegistre(versions: readonly VersionApi[]): string[] {
  const erreurs: string[] = [];
  const noms = new Set<string>();
  versions.forEach((v, i) => {
    if (!/^v[1-9]\d*$/.test(v.nom)) erreurs.push(`${v.nom} : nom invalide`);
    if (noms.has(v.nom)) erreurs.push(`${v.nom} : en double`);
    noms.add(v.nom);
    for (const [champ, j] of [
      ['publiee', v.publiee],
      ['obsolescenceAnnoncee', v.obsolescenceAnnoncee],
      ['retrait', v.retrait],
    ] as const)
      if (j !== undefined && (!JOUR.test(j) || Number.isNaN(date(j).getTime())))
        erreurs.push(`${v.nom} : ${champ} invalide`);
    if (v.retrait !== undefined && v.obsolescenceAnnoncee === undefined)
      erreurs.push(`${v.nom} : retrait sans annonce d'obsolescence`);
    if (v.obsolescenceAnnoncee !== undefined && date(v.obsolescenceAnnoncee) < date(v.publiee))
      erreurs.push(`${v.nom} : annonce antérieure à la publication`);
    if (
      v.retrait !== undefined &&
      v.obsolescenceAnnoncee !== undefined &&
      date(v.retrait) < plusMois(date(v.obsolescenceAnnoncee), MOIS_MAINTENUS)
    )
      erreurs.push(`${v.nom} : retrait moins de ${String(MOIS_MAINTENUS)} mois après l'annonce (API-05)`);
    if (v.obsolescenceAnnoncee !== undefined && i === versions.length - 1)
      erreurs.push(`${v.nom} : la dernière version ne peut être annoncée obsolète sans remplaçante`);
  });
  return erreurs;
}

/** En-têtes à poser sur toute réponse de la version ; 410 si elle est retirée, 404 si elle est inconnue. */
export function entetesVersion(
  nom: string,
  maintenant: Date,
  versions: readonly VersionApi[] = VERSIONS,
): Record<string, string> {
  const i = versions.findIndex((v) => v.nom === nom);
  const v = versions[i];
  if (v === undefined)
    throw new ErreurMetier('API_VERSION_UNKNOWN', 404, `version d'API inconnue : ${nom.slice(0, 16)}`);
  if (v.retrait !== undefined && maintenant >= date(v.retrait))
    throw new ErreurMetier('API_VERSION_RETIRED', 410, `la version ${v.nom} a été retirée le ${v.retrait}`);
  const e: Record<string, string> = { 'Api-Version': v.nom };
  if (v.obsolescenceAnnoncee !== undefined) {
    e['Deprecation'] = `@${String(Math.floor(date(v.obsolescenceAnnoncee).getTime() / 1000))}`;
    const suivante = versions[i + 1];
    if (suivante !== undefined) e['Link'] = `</api/${suivante.nom}>; rel="successor-version"`;
  }
  if (v.retrait !== undefined) e['Sunset'] = date(v.retrait).toUTCString();
  return e;
}
