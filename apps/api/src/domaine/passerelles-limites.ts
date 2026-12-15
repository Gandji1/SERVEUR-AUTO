/**
 * T2-05 — éléments de la configuration des passerelles qui bornent les clients (PKI-08), en fonctions pures :
 * zone de limitation de débit propre à chaque site, clé de limitation par adresse (IPv6 ramenée à son /64) et
 * bornes de taille de corps du pare-feu applicatif. Séparées de passerelles.ts pour rester lisibles et testables seules.
 */
import { createHash } from 'node:crypto';

/**
 * Nom de zone de limitation d'un site. INJECTIF : l'hexadécimal du nom ne peut pas donner deux fois la même zone
 * (l'ancien remplacement des caractères hors a-z0-9 par « _ » confondait `a-b.bni` et `a.b.bni`, donc leurs compteurs).
 * Le nom d'un site est ASCII (NOM de passerelles.ts) ; l'hexadécimal ne contient aucun caractère de directive.
 */
export function nomZoneLimitation(nom: string): string {
  return `s_${Buffer.from(nom, 'utf8').toString('hex')}`;
}

const G = '[0-9a-f]+';

/**
 * Motifs (expression régulière, gabarit de sortie) qui ramènent une adresse IPv6 TEXTUELLE à son préfixe /64 : les
 * quatre premiers groupes, la plage abrégée « :: » étant développée en groupes nuls. Un client IPv6 détient au moins
 * un /64 : sans cela, il changerait d'adresse à chaque requête pour échapper à la limite. L'adresse IPv4 (ou toute forme
 * non reconnue : IPv4 mappée, zone) ne correspond à aucun motif et sert de clé telle quelle.
 *
 * Forme complète (8 groupes) : les 4 premiers. Forme abrégée : k groupes avant « :: », m groupes après, k + m ≤ 7 ;
 * les quatre premiers groupes sont alors les k premiers (4 au plus), puis des zéros, puis, si m > 4, les m − 4 premiers
 * groupes de la queue.
 */
export function motifsPrefixe64(): { motif: string; sortie: string }[] {
  const r: { motif: string; sortie: string }[] = [];
  r.push({
    motif: `^(${G}):(${G}):(${G}):(${G})(?::${G}){4}$`,
    sortie: '${1}:${2}:${3}:${4}',
  });
  for (let k = 0; k <= 7; k++)
    for (let m = 0; k + m <= 7; m++) {
      // Captures : les groupes qui entrent dans la clé seulement ; les autres sont consommés sans capture.
      const gardesAvant = Math.min(k, 4);
      const gardesApres = Math.max(0, m - 4);
      const avant = Array.from({ length: k }, (_, i) => (i < gardesAvant ? `(${G})` : G)).join(':');
      const apres = Array.from({ length: m }, (_, i) => (i < gardesApres ? `(${G})` : G)).join(':');
      const motif = `^${avant}::${apres}$`;
      const zeros = 4 - gardesAvant - gardesApres;
      const noms = Array.from({ length: gardesAvant + gardesApres }, (_, i) => `\${${String(i + 1)}}`);
      const groupes = [...noms.slice(0, gardesAvant), ...Array<string>(zeros).fill('0'), ...noms.slice(gardesAvant)];
      r.push({ motif, sortie: groupes.join(':') });
    }
  return r;
}

/** Applique les motifs comme le fait la directive `map` de Caddy (premier motif qui correspond ; sinon l'adresse). */
export function clePrefixe64(adresse: string): string {
  for (const { motif, sortie } of motifsPrefixe64()) {
    const m = new RegExp(motif).exec(adresse);
    if (m !== null) return sortie.replace(/\$\{(\d)\}/g, (_, n: string) => m[Number(n)] ?? '');
  }
  return adresse;
}

/**
 * Lignes de la directive `map` qui produit `{cle_debit}` à partir de `source` (`{remote_host}` en service ; l'essai
 * peut y mettre un en-tête pour exercer les mêmes motifs dans Caddy sans réseau IPv6). Indentation par `i`.
 */
export function lignesCleDebit(source: string, i: string): string[] {
  return [
    `${i}map ${source} {cle_debit} {`,
    ...motifsPrefixe64().map(({ motif, sortie }) => `${i}${i}~${motif} "${sortie}"`),
    `${i}${i}default "${source}"`,
    `${i}}`,
  ];
}

/**
 * Bornes de corps du pare-feu applicatif, alignées sur la borne du site. `@coraza.conf-recommended` plafonne le corps à
 * 13 107 200 octets : sans ces directives, un site à 25 Mio refuserait en 413 tout corps au-delà de 12,5 Mio. Le corps
 * d'un envoi de fichiers (multipart) et le corps sans fichier (formulaire, JSON) reçoivent la même borne. La mémoire
 * tampon reste celle de la configuration recommandée : au-delà, Coraza déverse le corps sur disque.
 */
export function directivesCorps(corpsMaxOctets: number): string[] {
  const n = String(corpsMaxOctets);
  return [`SecRequestBodyLimit ${n}`, `SecRequestBodyNoFilesLimit ${n}`];
}

/** Empreinte stable d'un état du registre : change dès qu'une route ou une dérogation change (SEC-10, PKI-07). */
export function empreinteRegistre(etat: unknown): string {
  const stable = (v: unknown): unknown => {
    if (v instanceof Date) return `date:${String(v.getTime())}`;
    if (Array.isArray(v)) return v.map(stable);
    if (v !== null && typeof v === 'object')
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([c, x]) => [c, stable(x)]),
      );
    return v;
  };
  return createHash('sha256')
    .update(JSON.stringify(stable(etat)))
    .digest('hex');
}
