/**
 * Service des fichiers reçus (DAT-11 : « ne sont jamais exécutés »). À l'entrée, un exécutable est refusé
 * (medias.ts) ; ici, au service, un objet n'est jamais interprété par le navigateur :
 *  - type SÛR : le type annoncé n'est repris que s'il est un type admis ET confirmé par les octets ; sinon
 *    « application/octet-stream » ;
 *  - Content-Disposition: attachment — téléchargé, jamais affiché dans la page de l'origine de l'application ;
 *  - X-Content-Type-Options: nosniff — le navigateur ne « devine » pas un autre type ;
 *  - CSP « sandbox » et « default-src 'none' » — même ouvert, rien ne s'exécute.
 */
import { typeReel, type TypeMedia } from './medias.js';

const ADMIS: ReadonlySet<string> = new Set<TypeMedia>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
  'video/mp4',
  'video/webm',
  'text/plain',
]);

/** Nom de fichier proposé au téléchargement : ni séparateur de chemin, ni caractère de contrôle, ni guillemet. */
export function nomSur(nom: string | undefined): string {
  const propre = (nom ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f"\\/;]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return propre === '' ? 'fichier' : propre;
}

export function entetesDeService(octets: Uint8Array, typeStocke: string, nomFichier?: string): Record<string, string> {
  const reel = typeReel(octets);
  const type = ADMIS.has(typeStocke) && reel === typeStocke ? typeStocke : 'application/octet-stream';
  const nom = nomSur(nomFichier);
  return {
    'Content-Type': type === 'text/plain' ? 'text/plain; charset=utf-8' : type,
    'Content-Disposition': `attachment; filename="${nom.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(nom)}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Content-Length': String(octets.length),
  };
}
