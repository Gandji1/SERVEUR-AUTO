/**
 * T4-05 — Android : liens d'application vérifiés (CLI-27, ADR-23, ADR-24).
 *
 * « À partir d'Android 12, un lien d'application non vérifié ouvre le navigateur et non l'application » (CLI-27) : pour que
 * l'application navigateur intégrée s'ouvre directement depuis `https://acces.<domaine>/ouvrir/<nom>` (CLI-17 : lien profond),
 * Android vérifie un fichier « Digital Asset Links » servi par l'hôte d'amorçage sous
 * `/.well-known/assetlinks.json`, qui lie le domaine au paquet ET à l'empreinte du certificat de signature de l'application.
 *
 * Aucune empreinte réelle n'est dans le dépôt : elle naît de la clé de signature de l'application, détenue par le MOA
 * (guide docs/exploitation/client-android.md). Ce module ne fait que valider et formater ce que le MOA fournit.
 */

/** Chemin exact du fichier de liens (Android le lit à cet endroit, sans redirection). */
export const CHEMIN_ASSETLINKS = '/.well-known/assetlinks.json';

export interface LiensAndroid {
  /** Identifiant du paquet de l'application (ex. `net.souverain.navigateur`). */
  readonly paquet: string;
  /** Empreintes SHA-256 du certificat de signature, 32 octets en hexadécimal majuscule séparés par « : ». Au plus 4. */
  readonly empreintes: readonly string[];
}

const PAQUET = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const EMPREINTE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

/** Valide ce que le MOA fournit : refus au démarrage plutôt qu'un fichier de liens faux ou muet. */
export function lireLiensAndroid(x: unknown): LiensAndroid {
  const a = x as { paquet?: unknown; empreintes?: unknown } | null;
  if (a === null || typeof a !== 'object' || Object.keys(a).some((k) => k !== 'paquet' && k !== 'empreintes'))
    throw new Error('« androidLiens » : objet { paquet, empreintes } attendu');
  if (typeof a.paquet !== 'string' || a.paquet.length > 150 || !PAQUET.test(a.paquet))
    throw new Error('« androidLiens.paquet » : identifiant de paquet invalide');
  if (!Array.isArray(a.empreintes) || a.empreintes.length < 1 || a.empreintes.length > 4)
    throw new Error('« androidLiens.empreintes » : une à quatre empreintes SHA-256 attendues');
  const vues = new Set<string>();
  for (const e of a.empreintes as unknown[]) {
    if (typeof e !== 'string' || !EMPREINTE.test(e) || vues.has(e))
      throw new Error(
        '« androidLiens.empreintes » : empreinte SHA-256 « AA:BB:… » (32 octets, majuscules), sans doublon',
      );
    vues.add(e);
  }
  return { paquet: a.paquet, empreintes: [...vues] };
}

/** Contenu de `/.well-known/assetlinks.json` : permission de gérer les liens HTTPS de l'hôte (JSON compact, déterministe). */
export function assetLinks(l: LiensAndroid): string {
  return JSON.stringify([
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: l.paquet, sha256_cert_fingerprints: [...l.empreintes] },
    },
  ]);
}
